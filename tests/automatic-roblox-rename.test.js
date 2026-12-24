import test from 'node:test';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';

import {
  AUTO_RENAME_LOG_CHANNEL_ID,
  AUTO_RENAME_LOG_GUILD_ID,
  AUTOMATIC_RENAME_SETTING_KEY,
  createAutomaticRenameHandler,
} from '../src/automatic-roblox-rename.js';
import { createRobloxVerificationIntegration } from '../src/roblox-verification.js';

function makePool({
  settings = new Map(),
  links = new Map(),
  legacyGuilds = [],
  failOn = null,
} = {}) {
  return {
    settings,
    links,
    legacyGuilds,
    statements: [],
    execute: async (sql, params = []) => {
      const statement = String(sql).replace(/\s+/g, ' ').trim();
      this?.statements?.push(statement);
      if (/^\s*CREATE TABLE/i.test(statement)) return [[]];
      if (failOn && failOn.test(statement)) throw new Error('DB unavailable');
      if (/^SELECT setting_value FROM guild_settings/i.test(statement)) {
        const [guildId, key] = params;
        assert.equal(key, AUTOMATIC_RENAME_SETTING_KEY);
        const value = settings.get(`${guildId}:${key}`);
        return [value === undefined ? [] : [{ setting_value: value }]];
      }
      if (/^SELECT guild_id FROM nickname_sync_guilds/i.test(statement)) {
        return [legacyGuilds.includes(params[0]) ? [{ guild_id: params[0] }] : []];
      }
      if (/^SELECT discord_user_id, roblox_user_id, roblox_username FROM roblox_discord_links/i.test(statement)) {
        const link = links.get(params[0]);
        return [link ? [link] : []];
      }
      throw new Error(`Unexpected SQL: ${statement}`);
    },
  };
}

function makeClient({ channelGuildId = AUTO_RENAME_LOG_GUILD_ID, failFetch = null } = {}) {
  const logs = [];
  return {
    logs,
    channels: {
      fetch: async (channelId) => {
        if (failFetch) throw failFetch;
        assert.equal(channelId, AUTO_RENAME_LOG_CHANNEL_ID);
        return {
          guildId: channelGuildId,
          isTextBased: () => true,
          isSendable: () => true,
          send: async (payload) => { logs.push(payload); },
        };
      },
    },
  };
}

function makeMember({
  id = '123456789012345678',
  guildId = '1487258655840669807',
  guildName = 'Serveur A',
  nickname = null,
  manageable = true,
  setName = async () => {},
  setNicknameError = null,
  delayMs = 0,
} = {}) {
  const calls = [];
  return {
    id,
    guild: { id: guildId, name: guildName },
    user: { bot: false },
    nickname,
    manageable,
    calls,
    setNickname: async (value, reason) => {
      calls.push({ value, reason });
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (setNicknameError) throw setNicknameError;
    },
    setName,
  };
}

function logTitles(client) {
  return client.logs.map((payload) => {
    assert.equal(payload.flags, MessageFlags.IsComponentsV2);
    const container = typeof payload.components[0].toJSON === 'function'
      ? payload.components[0].toJSON()
      : payload.components[0];
    return container.components.map((component) => component.content || '').join('\n');
  });
}

const LINK = {
  discord_user_id: '123456789012345678',
  roblox_user_id: 42,
  roblox_username: 'Pilot_42',
};

test('toggle ON with an existing verified link renames the member and posts a V2 log', async () => {
  const pool = makePool({
    settings: new Map([[`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '1']]),
    links: new Map([['123456789012345678', LINK]]),
  });
  const client = makeClient();
  const handler = createAutomaticRenameHandler({ client, pool, logger: { error: () => {} } });
  const member = makeMember();

  await handler(member);

  assert.deepEqual(member.calls, [{ value: 'Pilot_42', reason: 'Synchronisation Roblox' }]);
  assert.match(logTitles(client).join('\n'), /SURNOM APPLIQUÉ/);
  assert.equal(pool.statements.some((sql) => /roblox_pending_links/i.test(sql)), false,
    'no verification flow is started');
});

test('toggle ON with no verification record performs no action and never starts verification', async () => {
  const pool = makePool({
    settings: new Map([[`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '1']]),
  });
  const client = makeClient();
  const handler = createAutomaticRenameHandler({ client, pool, logger: { error: () => {} } });
  const member = makeMember();

  await handler(member);

  assert.equal(member.calls.length, 0);
  assert.equal(pool.statements.some((sql) => /INSERT|roblox_pending_links/i.test(sql)), false);
  assert.match(logTitles(client).join('\n'), /COMPTE NON LIÉ/);
});

test('toggle OFF with a verified link performs no action', async () => {
  const pool = makePool({
    settings: new Map([[`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '0']]),
    links: new Map([['123456789012345678', LINK]]),
  });
  const client = makeClient();
  const handler = createAutomaticRenameHandler({ client, pool, logger: { error: () => {} } });
  const member = makeMember();

  await handler(member);

  assert.equal(member.calls.length, 0);
  assert.equal(client.logs.length, 0);
});

test('setting persists across bot restarts because every join reads the database', async () => {
  const pool = makePool({
    settings: new Map([[`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '1']]),
    links: new Map([['123456789012345678', LINK]]),
  });

  const firstClient = makeClient();
  const firstHandler = createAutomaticRenameHandler({ client: firstClient, pool, logger: { error: () => {} } });
  await firstHandler(makeMember());
  assert.equal(firstClient.logs.length, 1);

  // New handler/client = fresh process after restart, same MySQL state.
  const secondClient = makeClient();
  const restartedHandler = createAutomaticRenameHandler({ client: secondClient, pool, logger: { error: () => {} } });
  const memberAfterRestart = makeMember();
  await restartedHandler(memberAfterRestart);
  assert.deepEqual(memberAfterRestart.calls, [{ value: 'Pilot_42', reason: 'Synchronisation Roblox' }]);
});

test('database unavailability is handled gracefully with a log and no rename', async () => {
  const pool = makePool({ failOn: /^SELECT setting_value FROM guild_settings/ });
  const client = makeClient();
  const errors = [];
  const handler = createAutomaticRenameHandler({
    client,
    pool,
    logger: { error: (...args) => errors.push(args.join(' ')) },
  });
  const member = makeMember();

  await handler(member);

  assert.equal(member.calls.length, 0);
  assert.equal(errors.length, 1);
  assert.match(logTitles(client).join('\n'), /BASE INDISPONIBLE/);
});

test('Discord permission denial (50013) is handled gracefully with a V2 log', async () => {
  const error = Object.assign(new Error('Missing Permissions'), { code: 50013 });
  const pool = makePool({
    settings: new Map([[`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '1']]),
    links: new Map([['123456789012345678', LINK]]),
  });
  const client = makeClient();
  const errors = [];
  const handler = createAutomaticRenameHandler({
    client,
    pool,
    logger: { error: (...args) => errors.push(args.join(' ')) },
  });
  const member = makeMember({ setNicknameError: error });

  await handler(member);

  assert.equal(member.calls.length, 1);
  assert.equal(errors.length, 1);
  assert.match(logTitles(client).join('\n'), /PERMISSION REFUSÉE/);
});

test('Discord rate limit (429) is handled gracefully with a V2 log', async () => {
  const error = Object.assign(new Error('Too Many Requests'), { code: 429 });
  const pool = makePool({
    settings: new Map([[`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '1']]),
    links: new Map([['123456789012345678', LINK]]),
  });
  const client = makeClient();
  const handler = createAutomaticRenameHandler({
    client,
    pool,
    logger: { error: () => {} },
  });

  await handler(makeMember({ setNicknameError: error }));

  assert.match(logTitles(client).join('\n'), /LIMITE D’APPELS/);
});

test('concurrent duplicate joins are deduplicated, and subsequent joins still work', async () => {
  const pool = makePool({
    settings: new Map([[`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '1']]),
    links: new Map([['123456789012345678', LINK]]),
  });
  const client = makeClient();
  const handler = createAutomaticRenameHandler({ client, pool, logger: { error: () => {} } });
  const member = makeMember({ delayMs: 15 });

  await Promise.all([handler(member), handler(member), handler(member)]);
  assert.equal(member.calls.length, 1, 'only one rename for concurrent duplicates');

  const nextJoin = makeMember();
  await handler(nextJoin);
  assert.equal(nextJoin.calls.length, 1, 'a later join is not permanently blocked');
});

test('guild independence: OFF in one guild never affects another ON guild, explicit OFF overrides legacy enrollment', async () => {
  const pool = makePool({
    settings: new Map([
      [`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '1'],
      [`999999999999999999:${AUTOMATIC_RENAME_SETTING_KEY}`, '0'],
    ]),
    links: new Map([['123456789012345678', LINK]]),
    legacyGuilds: ['999999999999999999'],
  });
  const client = makeClient();
  const handler = createAutomaticRenameHandler({ client, pool, logger: { error: () => {} } });

  const onGuild = makeMember({ guildId: '1487258655840669807', guildName: 'Serveur A' });
  await handler(onGuild);
  assert.equal(onGuild.calls.length, 1);

  const offGuild = makeMember({ guildId: '999999999999999999', guildName: 'Serveur B' });
  await handler(offGuild);
  assert.equal(offGuild.calls.length, 0, 'explicit setting 0 wins over legacy nickname_sync_guilds');
});

test('legacy nickname_sync_guilds is used only when no explicit setting row exists', async () => {
  const pool = makePool({
    links: new Map([['123456789012345678', LINK]]),
    legacyGuilds: ['1487258655840669807'],
  });
  const handler = createAutomaticRenameHandler({ client: makeClient(), pool, logger: { error: () => {} } });
  const member = makeMember();
  await handler(member);
  assert.equal(member.calls.length, 1);
});

test('log channel guild guard prevents posting to a wrong guild, and fetch errors are swallowed', async () => {
  const pool = makePool({
    settings: new Map([[`1487258655840669807:${AUTOMATIC_RENAME_SETTING_KEY}`, '1']]),
    links: new Map([['123456789012345678', LINK]]),
  });
  const wrongGuildClient = makeClient({ channelGuildId: '111111111111111111' });
  await createAutomaticRenameHandler({ client: wrongGuildClient, pool, logger: { error: () => {} } })(makeMember());
  assert.equal(wrongGuildClient.logs.length, 0);

  const failingClient = makeClient({ failFetch: new Error('Unknown Channel') });
  const errors = [];
  const member = makeMember();
  await createAutomaticRenameHandler({
    client: failingClient,
    pool,
    logger: { error: (...args) => errors.push(args.join(' ')) },
  })(member);
  assert.equal(member.calls.length, 1, 'log failure never blocks the rename');
  assert.equal(errors.length, 1);
});

test('roblox-verification integration registers a single GuildMemberAdd listener wired to the handler', async () => {
  const listeners = [];
  const client = { on: (event, cb) => listeners.push({ event, cb }) };
  const handler = createAutomaticRenameHandler({
    client: makeClient(),
    pool: makePool(),
    logger: { error: () => {} },
  });

  await createRobloxVerificationIntegration({
    client,
    guildId: '1454217001626243288',
    pool: makePool(),
    onGuildMemberAdd: handler,
  });

  const joinListeners = listeners.filter((entry) => entry.event === 'guildMemberAdd');
  assert.equal(joinListeners.length, 1);
  await joinListeners[0].cb(makeMember({ guildId: '999999999999999999' }));
});
