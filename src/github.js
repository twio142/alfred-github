'use strict';
// https://docs.github.com/en/rest
// https://github.com/octokit/core.js

import { Octokit } from '@octokit/core';
import { paginateGraphQL } from '@octokit/plugin-paginate-graphql';
import { paginateRest } from '@octokit/plugin-paginate-rest';
import * as GQL from './graphql.js';
import { Enum } from './utils.js';

const MyOctokit = Octokit.plugin(paginateRest, paginateGraphQL);

class GitHub {
  #Octokit;
  static headers = { 'X-Github-Next-Global-ID': 1 };
  // #debug = !!process.env.alfred_debug;

  constructor({ auth, baseUrl }) {
    this.#Octokit = new MyOctokit({ auth, baseUrl });
  }

  static #REST = {
    MY_NOTIFICATIONS: [
      'GET /notifications',
      { all: false, per_page: 100 },
      // all (also show those marked as read): true / false (*)
    ],
    MARK_NOTIFICATION_AS_READ: [
      'PATCH /notifications/threads/{thread_id}',
      { thread_id: '' },
    ],
    UNSUBSCRIBE_NOTIFICATION: [
      'DELETE /notifications/threads/{thread_id}/subscription',
      { thread_id: '' },
    ],
    MY_GISTS: ['GET /gists', { per_page: 100 }],
    MY_STARRED_GISTS: ['GET /gists/starred', { per_page: 100 }],
    SEARCH_TOPIC: ['GET /search/topics', { q: '', per_page: 20 }],
    MY_CODESPACES: ['GET /user/codespaces', { per_page: 100 }],
    FORK_REPO: [
      'POST /repos/{owner}/{repo}/forks',
      { owner: '', repo: '', default_branch_only: true },
    ],
  };

  static #GQL = GQL;

  /**
   *
   * @param {string} action
   * @param {object} options
   * @param {object} context data from the cache, e.g. `previous` (the last
   * result for this action), which is never sent to the API
   * @returns {Promise<object>} response
   */
  async request(action, options = {}, context = {}) {
    let data;
    if (GitHub.#REST[action]) {
      const ACTION = GitHub.#REST[action];
      for (const key in options) {
        if (Object.keys(ACTION[1]).includes(key)) {
          ACTION[1][key] = options[key];
        }
      }
      ACTION[1].headers = GitHub.headers;
      if (options.multiPages) {
        data = await this.#Octokit.paginate(...ACTION);
      } else {
        data = (await this.#Octokit.request(...ACTION)).data;
        if (data?.total_count !== undefined && Array.isArray(data.items))
          data = data.items;
      }
      if (action === 'MY_NOTIFICATIONS') {
        data = await this.#getNotifications(data, context.previous);
      } else if (['MY_GISTS', 'MY_STARRED_GISTS'].includes(action)) {
        data = GitHub.#tidyGists(data);
      } else if (action === 'MY_CODESPACES') {
        data = data.map(
          ({
            name,
            state,
            repository: { full_name: repository },
            web_url: url,
            git_status,
            updated_at,
            last_used_at,
          }) => ({
            name,
            state,
            repository,
            url,
            git_status,
            updated_at,
            last_used_at,
          }),
        );
      } else if (action === 'FORK_REPO') {
        data = await this.#getRepo(data);
      }
    } else if (GitHub.#GQL[action]) {
      const ACTION = GitHub.#GQL[action];
      for (const key in ACTION[1]) {
        if (ACTION[1][key] instanceof Enum) {
          ACTION[1][key] = ACTION[1][key].includes(options[key])
            ? options[key]
            : ACTION[1][key][0];
        } else {
          ACTION[1][key] = options[key] === undefined ? ACTION[1][key] : options[key];
        }
      }
      ACTION[1].headers = GitHub.headers;
      // GitHub answers 502 when a query runs past its time limit, so a query
      // with a `first` variable is retried with half the page size.
      while (true) {
        try {
          data = options.multiPages
            ? await this.#Octokit.graphql.paginate(...ACTION)
            : await this.#Octokit.graphql(...ACTION);
          break;
        } catch (e) {
          if (![502, 504].includes(e.status) || !(ACTION[1].first > 1))
            throw e;
          ACTION[1].first = Math.floor(ACTION[1].first / 2);
        }
      }
      if (action === 'REPO_TREE') {
        data = await this.#getTree(data);
      } else {
        while (
          Object.values(data)[0] instanceof Object
          && data.nodes === undefined
        ) {
          data = Object.values(data)[0];
        }
        data = data.nodes || data;
      }
    } else {
      throw new Error(`Unknown action ${action}`);
    }
    return data;
  }

  /**
   * Turns raw notifications into list items. The web URL is derived from the
   * API URLs; Issue / PR states come from a single batched GraphQL query, and
   * releases cost one REST call each for their tag. A thread whose
   * `updated_at` matches the previous result is reused as is.
   * @param {object[]} list raw `GET /notifications` items
   * @param {object[]} previous the last resolved list, if cached
   * @returns {Promise<object[]>}
   */
  async #getNotifications(list, previous = []) {
    const known = new Map(
      (Array.isArray(previous) ? previous : []).map(n => [
        `${n.thread_id}@${n.updated_at}`,
        n,
      ]),
    );
    const items = list.map((raw) => {
      const item = GitHub.#parseNotification(raw);
      const hit = known.get(`${item.thread_id}@${item.updated_at}`);
      // Reuse only a fully resolved entry, so a failed lookup is retried.
      const resolved = item.needsState ? hit?.state : item.releasePath ? hit?.tag : hit;
      if (resolved) {
        Object.assign(item, { url: hit.url, state: hit.state, tag: hit.tag });
        item.needsState = false;
        item.releasePath = null;
      }
      return item;
    });

    await Promise.all([
      this.#resolveStates(items.filter(i => i.needsState)),
      ...items
        .filter(i => i.releasePath)
        .map(i => this.#resolveRelease(i)),
    ]);

    return items.map(({ needsState, releasePath, ...item }) => item);
  }

  static #parseNotification(raw) {
    const {
      reason,
      id: thread_id,
      subject: { title, url, latest_comment_url, type },
      repository: { full_name: repo, html_url: repoUrl },
      updated_at,
      unread,
    } = raw;
    const path = u => (u ? new URL(u).pathname : '');
    const item = {
      reason,
      title,
      url: repoUrl,
      type,
      repo,
      updated_at,
      unread,
      state: undefined,
      tag: undefined,
      thread_id,
      needsState: false,
      releasePath: null,
    };

    const [, kind, id] = path(url).match(/\/(issues|pulls|commits|releases)\/([^/]+)$/) || [];
    if (kind === 'issues' || kind === 'pulls') {
      item.url = `${repoUrl}/${kind === 'pulls' ? 'pull' : 'issues'}/${id}`;
      item.tag = Number(id);
      item.needsState = true;
      const [, from, commentId] = (latest_comment_url !== url
        && path(latest_comment_url).match(/\/(issues|pulls)\/comments\/(\d+)$/)) || [];
      if (from === 'issues')
        item.url += `#issuecomment-${commentId}`;
      else if (from === 'pulls')
        item.url += `#discussion_r${commentId}`;
    } else if (kind === 'commits') {
      item.url = `${repoUrl}/commit/${id}`;
    } else if (kind === 'releases') {
      item.url = `${repoUrl}/releases`;
      item.releasePath = path(url);
    } else if (type === 'Discussion') {
      item.url = `${repoUrl}/discussions`;
    }
    return item;
  }

  /**
   * Fills in `state` for Issue / PR items with one aliased GraphQL query per
   * 50 items. An item whose repository can't be read keeps `state` unset.
   * @param {object[]} items
   */
  async #resolveStates(items) {
    for (let i = 0; i < items.length; i += 50) {
      const chunk = items.slice(i, i + 50);
      const variables = {};
      const defs = [];
      const fields = [];
      chunk.forEach(({ repo, tag }, j) => {
        const [owner, name] = repo.split('/');
        Object.assign(variables, { [`o${j}`]: owner, [`r${j}`]: name, [`k${j}`]: tag });
        defs.push(`$o${j}: String!, $r${j}: String!, $k${j}: Int!`);
        fields.push(
          `n${j}: repository(owner: $o${j}, name: $r${j}) {
            issueOrPullRequest(number: $k${j}) {
              ... on Issue { issueState: state }
              ... on PullRequest { prState: state }
            }
          }`,
        );
      });
      let data;
      try {
        data = await this.#Octokit.graphql(
          `query(${defs.join(', ')}) { ${fields.join('\n')} }`,
          variables,
        );
      } catch (e) {
        // Partial errors (a deleted or inaccessible repo) still carry data.
        if (!e.data)
          throw e;
        data = e.data;
      }
      chunk.forEach((item, j) => {
        const node = data?.[`n${j}`]?.issueOrPullRequest;
        item.state = (node?.issueState || node?.prState)?.toLowerCase();
      });
    }
  }

  async #resolveRelease(item) {
    try {
      const { data } = await this.#Octokit.request(`GET ${item.releasePath}`);
      item.url = data.html_url;
      item.tag = data.tag_name;
    } catch {
      // A deleted release keeps the releases page as its link.
    }
  }

  async #getTree({ repository }) {
    const repo = repository.nameWithOwner;
    const url = repository.url;
    const ref = repository.defaultBranchRef.name;
    const { oid } = repository.defaultBranchRef.target.tree;
    const { data } = await this.#Octokit.request(
      `GET /repos/${repo}/git/trees/${oid}?recursive=true`,
      { headers: GitHub.headers },
    );
    const tree = data.tree.map(({ path, type, size }) => ({
      path,
      type,
      size,
      url: `${url}/${type}/${ref}/${path}`,
    }));
    return tree;
  }

  async #getRepo(repository) {
    const {
      node_id: id,
      full_name: nameWithOwner,
      owner: { node_id: ownerID },
      description,
      private: isPrivate,
      language,
      updated_at: updatedAt,
      stargazers_count: stargazerCount,
      open_issues: issuesCount,
      parent,
      homepage: homepageUrl,
      html_url: url,
      ssh_url: sshUrl,
      has_wiki: hasWikiEnabled,
    } = repository;
    return {
      id,
      nameWithOwner,
      owner: { id: ownerID },
      description,
      isPrivate,
      primaryLanguage: { name: language },
      pullRequests: {},
      issues: { totalCount: issuesCount },
      releases: {},
      updatedAt,
      stargazerCount,
      parent: parent
        ? {
            nameWithOwner: parent.full_name,
            url: parent.html_url,
            id: parent.node_id,
          }
        : null,
      url,
      sshUrl,
      homepageUrl,
      hasWikiEnabled,
    };
  }

  static #tidyGists = nodes =>
    nodes.map(
      ({
        node_id: id,
        html_url: url,
        files,
        public: _public,
        updated_at: updatedAt,
        description,
        owner: { login: owner },
      }) => {
        files = Object.values(files).map(f => ({
          name: f.filename,
          url: f.raw_url,
          size: f.size,
        }));
        return {
          id,
          url,
          files,
          public: _public,
          updatedAt,
          description,
          owner,
        };
      },
    );
}

export default GitHub;
