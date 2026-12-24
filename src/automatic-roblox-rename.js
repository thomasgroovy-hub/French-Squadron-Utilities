import { BOT_ACCENT_COLOR, createV2Message } from './components.js';
import { syncNickname } from './roblox-verification.js';

export const AUTOMATIC_RENAME_SETTING_KEY = 'automatic_roblox_rename';
export const AUTO_RENAME_LOG_CHANNEL_ID =
  process.env.AUTO_RENAME_LOG_CHANNEL_ID || '1546193398388494336';
export const AUTO_RENAME_LOG_GUILD_ID =
  process.env.AUTO_RENAME_LOG_GUILD_ID || '1487258655840669807';

const tableState = new WeakMap();

/**
 * Miroir de la migration `French-Squadron-Web/migrations/003_guild_settings.sql` :
 * les deux processus partagent la base MySQL principale et créent la table de
 * façon idempotente, quel que soit l'ordre de démarrage.
 */
async function ensureGuildSettingsTable(pool) {
  if (!pool || typeof pool.execute !== 'function') return false;
  let state = tableState.get(pool);
  if (!state) {
    state = { ready: false, initialization: null };
    tableState.set(pool, state);
  }
  if (state.ready) return true;
  if (state.initialization) return state.initialization;
  state.initialization = (async () => {
    try {
      await pool.execute(`
        CREATE TABLE IF NOT EXISTS guild_settings (
          guild_id VARCHAR(20) NOT NULL,
          setting_key VARCHAR(64) NOT NULL,
          setting_value VARCHAR(255) NOT NULL,
          updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
          PRIMARY KEY (guild_id, setting_key)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
      `);
      state.ready = true;
      return true;
    } catch (error) {
      console.error('[AutoRename] Unable to create guild_settings table:', error.message);
      return false;
    } finally {
      state.initialization = null;
    }
  })();
  return state.initialization;
}

function discordErrorCode(error) {
  return error?.code ?? error?.rawError?.code ?? null;
}

function describeApiFailure(error) {
  const code = discordErrorCode(error);
  if (code === 50013 || error?.message?.includes('Missing Permissions')) {
    return {
      kind: 'permission',
      title: 'RENOMMAGE AUTOMATIQUE · PERMISSION REFUSÉE',
      description: 'Le bot n’a pas la permission de modifier le surnom de ce membre.',
    };
  }
  if (code === 429 || error?.status === 429) {
    return {
      kind: 'rate_limit',
      title: 'RENOMMAGE AUTOMATIQUE · LIMITE D’APPELS',
      description: 'Discord a temporairement limité le renommage automatique.',
    };
  }
  return {
    kind: 'api',
    title: 'RENOMMAGE AUTOMATIQUE · ÉCHEC DISCORD',
    description: 'Le renommage automatique n’a pas pu être appliqué.',
  };
}

/**
 * Renommage automatique au retour de `Events.GuildMemberAdd`, sans nouvelle
 * vérification Roblox : la table `roblox_discord_links` reste la seule source de
 * vérité et `syncNickname` est réutilisé telle quelle.
 */
export function createAutomaticRenameHandler({
  client,
  pool,
  logChannelId = AUTO_RENAME_LOG_CHANNEL_ID,
  logGuildId = AUTO_RENAME_LOG_GUILD_ID,
  logger = console,
} = {}) {
  const inFlight = new Set();

  async function isEnabledForGuild(guildId) {
    if (!pool) return false;
    await ensureGuildSettingsTable(pool);
    const [rows] = await pool.execute(
      `SELECT setting_value FROM guild_settings
       WHERE guild_id = ? AND setting_key = ? LIMIT 1`,
      [guildId, AUTOMATIC_RENAME_SETTING_KEY],
    );
    if (rows.length > 0) {
      return String(rows[0].setting_value) === '1';
    }
    // Compatibilité avec l'inscription historique (/verification-check),
    // uniquement lorsqu'aucun réglage explicite n'existe pour cette guilde.
    const [legacy] = await pool.execute(
      'SELECT guild_id FROM nickname_sync_guilds WHERE guild_id = ? LIMIT 1',
      [guildId],
    );
    return legacy.length > 0;
  }

  async function getVerifiedLink(discordUserId) {
    const [rows] = await pool.execute(
      `SELECT discord_user_id, roblox_user_id, roblox_username
       FROM roblox_discord_links WHERE discord_user_id = ? LIMIT 1`,
      [discordUserId],
    );
    return rows[0] || null;
  }

  async function sendLog({ title, description, sections = [] }) {
    try {
      const channel = await client?.channels?.fetch(logChannelId);
      if (!channel?.isTextBased?.() || !channel.isSendable?.() || channel.guildId !== logGuildId) {
        return;
      }
      await channel.send(createV2Message({
        title,
        description,
        sections,
        accentColor: BOT_ACCENT_COLOR,
        footer: 'Zone-66 · Renommage automatique',
      }));
    } catch (error) {
      logger.error?.('[AutoRename] Unable to send log:', error.message);
    }
  }

  return async function handleMemberJoin(member) {
    if (member?.user?.bot) return;
    const guildId = member?.guild?.id;
    const userId = member?.id;
    if (!guildId || !userId) return;

    const flightKey = `${guildId}:${userId}`;
    if (inFlight.has(flightKey)) return;
    inFlight.add(flightKey);

    const context = [
      `**Serveur :** ${member.guild?.name || guildId} (\`${guildId}\`)`,
      `**Membre :** <@${userId}> (\`${userId}\`)`,
    ];

    try {
      let enabled;
      try {
        enabled = await isEnabledForGuild(guildId);
      } catch (error) {
        logger.error?.('[AutoRename] Unable to read guild setting:', error.message);
        await sendLog({
          title: 'RENOMMAGE AUTOMATIQUE · BASE INDISPONIBLE',
          description: 'Impossible de vérifier le réglage du serveur ; aucun surnom n’a été modifié.',
          sections: context,
        });
        return;
      }
      if (!enabled) return;

      let link;
      try {
        link = await getVerifiedLink(userId);
      } catch (error) {
        logger.error?.('[AutoRename] Unable to read verification link:', error.message);
        await sendLog({
          title: 'RENOMMAGE AUTOMATIQUE · BASE INDISPONIBLE',
          description: 'Impossible de consulter les liaisons Roblox vérifiées ; aucun surnom n’a été modifié.',
          sections: context,
        });
        return;
      }

      if (!link?.roblox_username) {
        await sendLog({
          title: 'RENOMMAGE AUTOMATIQUE · COMPTE NON LIÉ',
          description: 'Aucune vérification Roblox existante ; aucune action effectuée.',
          sections: context,
        });
        return;
      }

      context.push(`**Pseudo Roblox :** ${link.roblox_username}`);

      try {
        const result = await syncNickname(member, link.roblox_username, { overwrite: false });
        if (result === 'renamed') {
          await sendLog({
            title: 'RENOMMAGE AUTOMATIQUE · SURNOM APPLIQUÉ',
            description: `Le surnom du membre a été défini sur **${link.roblox_username}**.`,
            sections: context,
          });
        } else if (result === 'has_nickname') {
          await sendLog({
            title: 'RENOMMAGE AUTOMATIQUE · SURNOM EXISTANT',
            description: 'Le membre possède déjà un surnom ; il a été conservé.',
            sections: context,
          });
        } else if (result === 'not_manageable') {
          await sendLog({
            title: 'RENOMMAGE AUTOMATIQUE · MEMBRE NON GÉRABLE',
            description: 'Le bot ne peut pas modifier le surnom de ce membre (rôle trop élevé).',
            sections: context,
          });
        }
      } catch (error) {
        const failure = describeApiFailure(error);
        logger.error?.('[AutoRename] Discord nickname update failed:', error.message);
        await sendLog({
          title: failure.title,
          description: failure.description,
          sections: [...context, `**Détail :** ${error.message || 'Erreur inconnue'}`],
        });
      }
    } catch (error) {
      logger.error?.('[AutoRename] guildMemberAdd failed:', error.message);
    } finally {
      inFlight.delete(flightKey);
    }
  };
}
