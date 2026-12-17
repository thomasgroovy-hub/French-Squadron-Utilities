import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import {
  createRobloxVerificationIntegration,
  getRobloxProfile,
  RobloxApiError,
} from '../src/roblox-verification.js';

const TEST_API_KEY = 'test-open-cloud-api-key';
const originalOpenCloudApiKey = process.env.ROBLOX_OPEN_CLOUD_API_KEY;
process.env.ROBLOX_OPEN_CLOUD_API_KEY = TEST_API_KEY;

const CODE_NOT_FOUND_MESSAGE = 'Le code n’est pas présent dans ta bio Roblox.';
const OMIT_ABOUT = Symbol('omit about');
const BIO_UNREADABLE_MESSAGE = 'Impossible de lire ta bio Roblox pour le moment. Vérifie que ton code y est bien présent et que la visibilité de ta bio autorise les applications tierces à la consulter, puis réessaie.';
const TEMPORARILY_UNAVAILABLE_MESSAGE = 'Roblox est temporairement indisponible. Réessaie dans quelques instants.';

after(() => {
  if (originalOpenCloudApiKey === undefined) delete process.env.ROBLOX_OPEN_CLOUD_API_KEY;
  else process.env.ROBLOX_OPEN_CLOUD_API_KEY = originalOpenCloudApiKey;
});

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
  const pendingHandlers = [...handlers];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), options });
    const handler = pendingHandlers.shift();
    if (!handler) throw new Error(`Unexpected fetch request to ${url}`);
    if (handler instanceof Error) throw handler;
    const status = handler.status ?? 200;
    return {
      ok: handler.ok ?? (status >= 200 && status < 300),
      status,
      headers: new Headers(handler.headers ?? {}),
      json: async () => {
        if (handler.invalidJson) throw new SyntaxError('Invalid JSON');
        return handler.body;
      },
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

function profile(about = 'My verification code is ABC123', overrides = {}) {
  const body = {
    id: '1001',
    name: 'Pilot_42',
    createTime: '2020-01-01T00:00:00.000Z',
    ...overrides,
  };
  if (about !== OMIT_ABOUT) body.about = about;
  return { body };
}

async function createIntegration(pool, robloxRequestOptions = {}) {
  return createRobloxVerificationIntegration({
    client: createClient(),
    guildId: 'guild-id',
    pool,
    robloxRequestOptions: { retryDelayMs: 0, ...robloxRequestOptions },
  });
}

test('verifies a code from the Open Cloud profile and persists the link once', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1001 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction();

  await withFetch([profile('My verification code is ABC123', { id: '1001' })], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, 'https://apis.roblox.com/cloud/v2/users/1001');
    assert.equal(requests[0].options.cache, 'no-store');
    assert.equal(requests[0].options.headers.accept, 'application/json');
    assert.equal(requests[0].options.headers['cache-control'], 'no-cache');
    assert.equal(requests[0].options.headers['x-api-key'], TEST_API_KEY);
    assert.ok(!requests[0].url.includes(TEST_API_KEY));
  });

  assert.equal(pool.state.insertCount, 1);
  assert.deepEqual(pool.state.links.get('discord-user'), {
    discord_user_id: 'discord-user',
    roblox_user_id: 1001,
    roblox_username: 'Pilot_42',
  });
  assert.equal(pool.state.pending, null);
  assert.match(textFrom(interaction.replies.at(-1)), /Vérification réussie/);
  assert.ok(!textFrom(interaction.replies.at(-1)).includes(TEST_API_KEY));
});

test('keeps the request active when the code is absent from the fresh bio', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1002 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('absent-user');

  await withFetch([profile('No code here', { id: '1002' })], () => integration.handleInteraction(interaction));

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.equal(interaction.replies.at(-1), CODE_NOT_FOUND_MESSAGE);
});

test('does not report a missing, empty, or non-string bio as an absent code', async () => {
  const cases = [
    { label: 'omitted', about: OMIT_ABOUT },
    { label: 'empty', about: '' },
    { label: 'whitespace', about: '   ' },
    { label: 'null', about: null },
    { label: 'non-string', about: 42 },
  ];

  for (const [index, testCase] of cases.entries()) {
    const robloxUserId = 1010 + index;
    const pool = createPool({ pending: pending({ roblox_user_id: robloxUserId }) });
    const integration = await createIntegration(pool);
    const interaction = createCheckInteraction(`unreadable-bio-user-${index}`);

    await withFetch([profile(testCase.about, { id: String(robloxUserId) })], async (requests) => {
      await integration.handleInteraction(interaction);
      assert.equal(requests.length, 1);
    });

    assert.ok(pool.state.pending, `${testCase.label} bio must keep the request active`);
    assert.equal(pool.state.links.size, 0, `${testCase.label} bio must not create a link`);
    assert.equal(interaction.replies.at(-1), BIO_UNREADABLE_MESSAGE, `${testCase.label} bio message`);
    assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
  }
});

test('reports an unauthorized API key separately and does not retry it', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1020 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('unauthorized-user');

  await withFetch([{ status: 401, body: { message: 'Unauthorized' } }], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 1);
  });

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.match(interaction.replies.at(-1), /clé API Open Cloud du bot est refusée/);
  assert.match(interaction.replies.at(-1), /administrateur/);
  assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
});

test('reports forbidden Open Cloud access separately and does not retry it', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1021 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('forbidden-user');

  await withFetch([{ status: 403, body: { message: 'Forbidden' } }], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 1);
  });

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.match(interaction.replies.at(-1), /refuse au bot l’accès aux profils/);
  assert.match(interaction.replies.at(-1), /administrateur/);
  assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
});

test('reports a missing Roblox account separately from a missing code', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1022 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('not-found-user');

  await withFetch([{ status: 404, body: { message: 'Not found' } }], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 1);
  });

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.match(interaction.replies.at(-1), /compte Roblox est introuvable/);
  assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
});

test('retries a rate-limited request when Roblox allows it', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1023 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('rate-limit-recovered-user');

  await withFetch([
    { status: 429, headers: { 'retry-after': '0' }, body: { message: 'Too many requests' } },
    profile('Code ABC123', { id: '1023' }),
  ], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].options.headers['x-api-key'], TEST_API_KEY);
  });

  assert.equal(pool.state.pending, null);
  assert.equal(pool.state.links.get('rate-limit-recovered-user').roblox_username, 'Pilot_42');
  assert.match(textFrom(interaction.replies.at(-1)), /Vérification réussie/);
});

test('stops retrying persistent rate limits and reports them clearly', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1024 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('rate-limited-user');
  const rateLimited = { status: 429, headers: { 'retry-after': '0' }, body: { message: 'Too many requests' } };

  await withFetch([rateLimited, rateLimited, rateLimited], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 3);
  });

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.match(interaction.replies.at(-1), /Roblox limite temporairement les requêtes/);
  assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
});

test('retries a temporary server failure and succeeds once Roblox recovers', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1025 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('server-recovered-user');

  await withFetch([
    { status: 503, body: { message: 'Service unavailable' } },
    profile('Code ABC123', { id: '1025' }),
  ], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 2);
  });

  assert.equal(pool.state.pending, null);
  assert.equal(pool.state.links.get('server-recovered-user').roblox_username, 'Pilot_42');
  assert.match(textFrom(interaction.replies.at(-1)), /Vérification réussie/);
});

test('stops retrying persistent server failures and reports them clearly', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1026 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('server-error-user');
  const serverError = { status: 500, body: { message: 'Internal server error' } };

  await withFetch([serverError, serverError, serverError], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 3);
  });

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.equal(interaction.replies.at(-1), TEMPORARILY_UNAVAILABLE_MESSAGE);
});

test('reports network failures separately from a missing code without retrying', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1027 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('api-failure-user');

  await withFetch([new Error('network down')], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 1);
  });

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.equal(interaction.replies.at(-1), TEMPORARILY_UNAVAILABLE_MESSAGE);
  assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
});

test('reports malformed JSON as an invalid response instead of a missing code', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1028 }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('malformed-json-user');

  await withFetch([{ status: 200, invalidJson: true }], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 1);
  });

  assert.ok(pool.state.pending);
  assert.equal(pool.state.links.size, 0);
  assert.match(interaction.replies.at(-1), /Roblox a renvoyé une réponse invalide/);
  assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
});

test('rejects malformed profile payloads without caching them', async () => {
  const requestOptions = { retryDelayMs: 0 };

  await withFetch([profile('Code ABC123', { id: '9999' })], async (requests) => {
    await assert.rejects(
      getRobloxProfile(1029, { requestOptions }),
      (error) => error instanceof RobloxApiError && error.kind === 'invalid_response',
    );
    assert.equal(requests.length, 1);
  });

  await withFetch([profile('Code ABC123', { id: '1029', name: '   ' })], async (requests) => {
    await assert.rejects(
      getRobloxProfile(1029, { requestOptions }),
      (error) => error instanceof RobloxApiError && error.kind === 'invalid_response',
    );
    assert.equal(requests.length, 1);
  });

  await withFetch([profile('Code ABC123', { id: '1029' })], async (requests) => {
    const result = await getRobloxProfile(1029, { requestOptions });
    assert.equal(result.username, 'Pilot_42');
    assert.equal(requests.length, 1);
  });
});

test('rejects invalid Roblox user ids before calling Roblox', async () => {
  await withFetch([], async (requests) => {
    for (const invalidId of ['', '0', '-1', 'abc', '10.5']) {
      await assert.rejects(
        getRobloxProfile(invalidId, { requestOptions: { retryDelayMs: 0 } }),
        (error) => error instanceof RobloxApiError && error.kind === 'invalid_user_id',
      );
    }
    assert.equal(requests.length, 0);
  });
});

test('reports missing Open Cloud configuration without calling Roblox', async () => {
  const savedApiKey = process.env.ROBLOX_OPEN_CLOUD_API_KEY;
  delete process.env.ROBLOX_OPEN_CLOUD_API_KEY;
  try {
    await withFetch([], async (requests) => {
      await assert.rejects(
        getRobloxProfile(1030, { requestOptions: { retryDelayMs: 0 } }),
        (error) => error instanceof RobloxApiError && error.kind === 'not_configured',
      );
      assert.equal(requests.length, 0);
    });

    const pool = createPool({ pending: pending({ roblox_user_id: 1030 }) });
    const integration = await createIntegration(pool);
    const interaction = createCheckInteraction('missing-key-user');

    await withFetch([], async (requests) => {
      await integration.handleInteraction(interaction);
      assert.equal(requests.length, 0);
    });

    assert.ok(pool.state.pending);
    assert.equal(pool.state.links.size, 0);
    assert.match(interaction.replies.at(-1), /configuration Open Cloud du bot est incomplète/);
    assert.match(interaction.replies.at(-1), /administrateur/);
    assert.doesNotMatch(interaction.replies.at(-1), /n’est pas présent/);
  } finally {
    if (savedApiKey === undefined) delete process.env.ROBLOX_OPEN_CLOUD_API_KEY;
    else process.env.ROBLOX_OPEN_CLOUD_API_KEY = savedApiKey;
  }
});

test('caches Open Cloud profiles for lookups until a refresh is forced', async () => {
  const requestOptions = { retryDelayMs: 0 };
  await withFetch([
    profile('Initial bio', { id: '1031' }),
    profile('Updated bio', { id: '1031' }),
  ], async (requests) => {
    const first = await getRobloxProfile(1031, { requestOptions });
    assert.deepEqual(first, {
      id: '1031',
      username: 'Pilot_42',
      about: 'Initial bio',
      createdAt: new Date('2020-01-01T00:00:00.000Z'),
    });

    const cached = await getRobloxProfile('1031', { requestOptions });
    assert.equal(cached, first);
    assert.equal(requests.length, 1);

    const refreshed = await getRobloxProfile(1031, { forceRefresh: true, requestOptions });
    assert.equal(refreshed.about, 'Updated bio');
    assert.equal(requests.length, 2);
    assert.equal(requests[1].options.cache, 'no-store');
  });
});

test('bypasses a stale cached bio during verification', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1003 }) });
  const integration = await createIntegration(pool);

  await withFetch([
    profile('Old bio', { id: '1003' }),
    profile('Updated with ABC123', { id: '1003' }),
  ], async (requests) => {
    const cachedProfile = await getRobloxProfile(1003, { requestOptions: { retryDelayMs: 0 } });
    assert.equal(cachedProfile.about, 'Old bio');
    await integration.handleInteraction(createCheckInteraction('stale-user'));

    assert.equal(requests.length, 2, 'verification must fetch again instead of using the cached bio');
    assert.equal(requests[1].options.headers['x-api-key'], TEST_API_KEY);
    assert.equal(requests[1].options.cache, 'no-store');
  });

  assert.equal(pool.state.links.get('stale-user').roblox_username, 'Pilot_42');
});

test('removes an expired request without querying Roblox', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1008, expired: true }) });
  const integration = await createIntegration(pool);
  const interaction = createCheckInteraction('expired-user');

  await withFetch([], async (requests) => {
    await integration.handleInteraction(interaction);
    assert.equal(requests.length, 0);
  });

  assert.equal(pool.state.pending, null);
  assert.equal(interaction.replies.at(-1), 'Le code a expiré.');
});

test('a repeated verification click cannot create a second link', async () => {
  const pool = createPool({ pending: pending({ roblox_user_id: 1006 }) });
  const integration = await createIntegration(pool);
  const first = createCheckInteraction('repeat-user');
  const second = createCheckInteraction('repeat-user');

  await withFetch([profile('ABC123', { id: '1006' })], async (requests) => {
    await integration.handleInteraction(first);
    await integration.handleInteraction(second);
    assert.equal(requests.length, 1);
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
  let requestCount = 0;
  globalThis.fetch = async () => {
    requestCount += 1;
    await firstFetch;
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => ({
        id: '1007',
        name: 'Pilot_42',
        about: 'ABC123',
        createTime: '2020-01-01T00:00:00.000Z',
      }),
    };
  };
  try {
    const firstCheck = integration.handleInteraction(first);
    await new Promise((resolve) => setImmediate(resolve));
    await integration.handleInteraction(second);
    assert.equal(requestCount, 1);
    releaseFetch();
    await firstCheck;
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(pool.state.insertCount, 1);
  assert.equal(pool.state.pending, null);
  assert.match(textFrom(second.directReplies.at(-1)), /déjà en cours/);
});
