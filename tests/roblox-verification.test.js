import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRobloxVerificationIntegration,
  getRobloxProfile,
} from '../src/roblox-verification.js';

function createPool({ pending = null, linkedDiscordUserId = null } = {}) {
  const state = {
    pending,
    links: new Map(),
    insertCount: 0,
  };
  if (linkedDiscordUserId) state.links.set('other', { discord_user_id: linkedDiscordUserId });

  const getPendingRow = () => state.pending && ({
    ...state.pending,
    expired: state.pending.expired ? 1 : 0,
  });
  const connection = {
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release: () => {},
    execute: async (sql, params = []) => {
      if (/^SELECT roblox_user_id, verification_code, expires_at, expires_at <= UTC_TIMESTAMP\(\) AS expired FROM roblox_pending_links/i.test(sql)) {
        const row = getPendingRow();
        return [row ? [row] : []];
      }
      if (/^SELECT discord_user_id FROM roblox_discord_links WHERE roblox_user_id/i.test(sql)) {
        const conflict = [...state.links.values()].find((link) => String(link.roblox_user_id) === String(params[0]));
        return [conflict ? [conflict] : []];
      }
      if (/^DELETE FROM roblox_discord_links WHERE discord_user_id/i.test(sql)) {
        state.links.delete(params[0]);
        return [{ affectedRows: 1 }];
      }
      if (/^INSERT INTO roblox_discord_links/i.test(sql)) {
        const [discordUserId, robloxUserId, robloxUsername] = params;
        state.links.set(discordUserId, {
          discord_user_id: discordUserId,
          roblox_user_id: robloxUserId,
          roblox_username: robloxUsername,
        });
        state.insertCount += 1;
        return [{ affectedRows: 1 }];
      }
      if (/^DELETE FROM roblox_pending_links WHERE discord_user_id/i.test(sql)) {
        state.pending = null;
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected transaction statement: ${sql}`);
    },
  };

  return {
    state,
    execute: async (sql, params = []) => {
      if (/^\s*CREATE TABLE/i.test(sql)) return [[]];
      if (/^SELECT roblox_user_id, verification_code, expires_at, expires_at <= UTC_TIMESTAMP\(\) AS expired FROM roblox_pending_links/i.test(sql)) {
        const row = getPendingRow();
        return [row ? [row] : []];
      }
      if (/^DELETE FROM roblox_pending_links WHERE discord_user_id/i.test(sql)) {
        if (state.pending?.expired) state.pending = null;
        return [{ affectedRows: 1 }];
      }
      throw new Error(`Unexpected pool statement: ${sql} (${params.join(', ')})`);
    },
    getConnection: async () => connection,
  };
}

function createClient() {
  return {
    guilds: { cache: new Map() },
    on: () => {},
  };
}

function createCheckInteraction(userId = 'discord-user') {
  const replies = [];
  const directReplies = [];
  return {
    user: { id: userId },
    member: null,
    replies,
    directReplies,
    deferReply: async () => {},
    editReply: async (payload) => { replies.push(payload); },
    reply: async (payload) => { directReplies.push(payload); },
    isChatInputCommand: () => false,
    isButton: () => true,
    isModalSubmit: () => false,
    customId: 'verify_panel_check',
  };
}

function textFrom(payload) {
  return typeof payload === 'string' ? payload : JSON.stringify(payload);
}

async function withFetch(handlers, action) {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    const handler = handlers.shift();
    if (handler instanceof Error) throw handler;
    return {
      ok: handler.ok ?? true,
      status: handler.status ?? 200,
      json: async () => handler.body,
    };
  };
  try {
    return await action(requests);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function pending(overrides = {}) {
  return {
    roblox_user_id: 1001,
    verification_code: 'ABC123',
    expires_at: '2099-01-01 00:00:00',
    expired: false,
    ...overrides,
  };
}

function profile(description = '') {
  return { body: { id: 1001, name: 'Pilot_42', description, created: '2020-01-01T00:00:00.000Z' } };
}

async function createIntegration(pool) {
  return createRobloxVerificationIntegration({
    client: createClient(),
    guildId: 'guild-id',
    pool,
  });
}

test('verifies a code present in a freshly retrieved Roblox bio', async () => {
  const pool = createPool({ pending: pending() });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction();

  await withFetch([profile('My verification code is ABC123')], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].options.cache, 'no-store');
    assert.equal(requests[0].options.headers['cache-control'], 'no-cache');
  });

  assert.equal(pool.state.links.get('discord-user').roblox_username, 'Pilot_42');
  assert.equal(pool.state.pending, null);
  assert.match(textFrom(interaction.replies.at(-1)), /Vérification réussie/);
});

test('keeps the request active when the code is absent from the fresh bio', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1002 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('absent-user');

  await withFetch([{ body: { id: 1002, name: 'Pilot_42', description: 'No code here' } }], () => integration.handleInteraction(interaction));

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.equal(interaction.replies.at(-1), 'Le code n’est pas présent dans ta bio Roblox.');
});

test('bypasses a stale cached description after the Roblox bio changes', async () => {
  await withFetch([
    { body: { id: 1003, name: 'Pilot_42', description: 'Old bio' } },
    { body: { id: 1003, name: 'Pilot_42', description: 'Updated with ABC123' } },
  ], async (requests) => {
    await getRobloxProfile(1003);
    const pool = createPool({ pending: pending({ roblox_user_id: 1003 }) });
    const integration = await createIntegration(pool);
    await integration.handleInteraction(createCheckInteraction('stale-user'));

    assert.equal(requests.length, 2, 'verification must fetch again instead of using the cached bio');
    assert.equal(pool.state.links.get('stale-user').roblox_username, 'Pilot_42');
  });
});

test('reports Roblox API failures separately from a missing code', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1004 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('api-failure-user');

  await withFetch([new Error('network down')], () => integration.handleInteraction(interaction));

  assert.ok(pool.state.pending);
  assert.match(interaction.replies.at(-1), /Impossible de récupérer ta bio Roblox/);
  assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
});

test('handles an empty or missing Roblox description as a code mismatch without throwing', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1005 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('empty-bio-user');

  await withFetch([{ body: { id: 1005, name: 'Pilot_42' } }], () => integration.handleInteraction(interaction));

  assert.ok(pool.state.pending);
  assert.equal(interaction.replies.at(-1), 'Le code n’est pas présent dans ta bio Roblox.');
});

test('removes an expired request without querying Roblox', async () => {
  const pool = createPool({ pending: pending({ expired: true }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('expired-user');

  await withFetch([], () => integration.handleInteraction(interaction));

  assert.equal(pool.state.pending, null);
  assert.equal(interaction.replies.at(-1), 'Le code a expiré.');
});

test('a repeated verification click cannot create a second link', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1006 }) });
  const integration = await createIntegration(pool);
  const first = createCheckInteraction('repeat-user');
  const second = createCheckInteraction('repeat-user');

  await withFetch([{ body: { id: 1006, name: 'Pilot_42', description: 'ABC123' } }], async () => {
    await integration.handleInteraction(first);
    await integration.handleInteraction(second);
  });

  assert.equal(pool.state.insertCount, 1);
  assert.equal(second.replies.at(-1), 'Aucune demande active.');
});

test('concurrent verification clicks are rejected while the first request is running', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1007 }) });
  const integration = await createIntegration(pool);
  const first = createCheckInteraction('concurrent-user');
  const second = createCheckInteraction('concurrent-user');
  let releaseFetch;
  const firstFetch = new Promise((resolve) => { releaseFetch = resolve; });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    await firstFetch;
    return { ok: true, status: 200, json: async () => ({ id: 1007, name: 'Pilot_42', description: 'ABC123' }) };
  };
  try {
    const firstCheck = integration.handleInteraction(first);
    await new Promise((resolve) => setImmediate(resolve));
    await integration.handleInteraction(second);
    releaseFetch();
    await firstCheck;
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(pool.state.insertCount, 1);
  assert.match(textFrom(second.directReplies.at(-1)), /déjà en cours/);
});
