import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

// hk_migrations is created by the runtime migrator itself (see migrator.ts), not by a migration.

export const hkMeta = sqliteTable('hk_meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export const hkPerson = sqliteTable('hk_person', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  appId: text('app_id'),
  settings: text('settings').notNull().default('{}'),
  createdAt: integer('created_at').notNull(),
  disabledAt: integer('disabled_at'),
});

export const hkRole = sqliteTable(
  'hk_role',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    permissions: text('permissions').notNull().default('[]'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [uniqueIndex('hk_role_name_unique').on(t.name)],
);

export const hkPersonRole = sqliteTable(
  'hk_person_role',
  {
    personId: text('person_id')
      .notNull()
      .references(() => hkPerson.id, { onDelete: 'cascade' }),
    roleId: text('role_id')
      .notNull()
      .references(() => hkRole.id),
  },
  (t) => [primaryKey({ columns: [t.personId, t.roleId] }), index('hk_person_role_role').on(t.roleId)],
);

export const hkPersonPermission = sqliteTable(
  'hk_person_permission',
  {
    personId: text('person_id')
      .notNull()
      .references(() => hkPerson.id, { onDelete: 'cascade' }),
    permission: text('permission').notNull(),
    effect: text('effect', { enum: ['allow', 'deny'] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.personId, t.permission] })],
);

export const hkInvite = sqliteTable(
  'hk_invite',
  {
    id: text('id').primaryKey(),
    personId: text('person_id')
      .notNull()
      .references(() => hkPerson.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
    revokedAt: integer('revoked_at'),
    usedBySessionId: text('used_by_session_id'),
  },
  (t) => [
    uniqueIndex('hk_invite_token_hash_unique').on(t.tokenHash),
    index('hk_invite_person').on(t.personId),
    index('hk_invite_used_by_session').on(t.usedBySessionId),
  ],
);

export const hkSession = sqliteTable(
  'hk_session',
  {
    id: text('id').primaryKey(),
    personId: text('person_id')
      .notNull()
      .references(() => hkPerson.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    lastSeenAt: integer('last_seen_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    revokedAt: integer('revoked_at'),
    createdVia: text('created_via', { enum: ['invite', 'pair', 'setup', 'passkey'] }).notNull(),
    userAgent: text('user_agent'),
    label: text('label'),
    stepupTokenHash: text('stepup_token_hash'),
    stepupStartedAt: integer('stepup_started_at'),
    stepupUntil: integer('stepup_until'),
    viewAsPersonId: text('view_as_person_id').references(() => hkPerson.id, { onDelete: 'set null' }),
  },
  (t) => [uniqueIndex('hk_session_token_hash_unique').on(t.tokenHash), index('hk_session_person').on(t.personId)],
);

export const hkPairCode = sqliteTable(
  'hk_pair_code',
  {
    id: text('id').primaryKey(),
    personId: text('person_id')
      .notNull()
      .references(() => hkPerson.id, { onDelete: 'cascade' }),
    issuedBySessionId: text('issued_by_session_id').notNull(),
    codeHash: text('code_hash').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
    usedBySessionId: text('used_by_session_id'),
  },
  (t) => [
    index('hk_pair_code_code_hash').on(t.codeHash),
    index('hk_pair_code_issued_by').on(t.issuedBySessionId),
    index('hk_pair_code_used_by_session').on(t.usedBySessionId),
  ],
);

export const hkPasskey = sqliteTable(
  'hk_passkey',
  {
    id: text('id').primaryKey(),
    personId: text('person_id')
      .notNull()
      .references(() => hkPerson.id, { onDelete: 'cascade' }),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports').notNull().default('[]'),
    name: text('name').notNull(),
    createdAt: integer('created_at').notNull(),
    lastUsedAt: integer('last_used_at'),
  },
  (t) => [index('hk_passkey_person').on(t.personId)],
);

export const hkChallenge = sqliteTable(
  'hk_challenge',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id'),
    purpose: text('purpose', { enum: ['setup-register', 'register', 'stepup', 'signin'] }).notNull(),
    challenge: text('challenge').notNull(),
    expiresAt: integer('expires_at').notNull(),
  },
  (t) => [index('hk_challenge_session').on(t.sessionId)],
);

export const hkRate = sqliteTable('hk_rate', {
  key: text('key').primaryKey(),
  windowStart: integer('window_start').notNull(),
  count: integer('count').notNull(),
});

export const hkAudit = sqliteTable(
  'hk_audit',
  {
    id: text('id').primaryKey(),
    at: integer('at').notNull(),
    actorPersonId: text('actor_person_id'),
    action: text('action').notNull(),
    target: text('target'),
    detail: text('detail').notNull().default('{}'),
  },
  (t) => [index('hk_audit_at').on(t.at)],
);

export const hkSetup = sqliteTable('hk_setup', {
  id: integer('id').primaryKey(),
  generatedCode: text('generated_code'),
  completedAt: integer('completed_at'),
  configuredRetiredAt: integer('configured_retired_at'),
});

/** One row per scheduled job of a module: when it last started and until when its current run holds it. */
export const hkJob = sqliteTable(
  'hk_job',
  {
    module: text('module').notNull(),
    job: text('job').notNull(),
    lastRun: integer('last_run'),
    runningUntil: integer('running_until'),
  },
  (t) => [primaryKey({ columns: [t.module, t.job] })],
);

/**
 * The Web Push subscription of a signed-in device: one per session. Revoking the session, signing out
 * and disabling the person delete it; sending also checks that the session and person are still active.
 */
export const hkPushSubscription = sqliteTable(
  'hk_push_subscription',
  {
    sessionId: text('session_id').primaryKey(),
    personId: text('person_id')
      .notNull()
      .references(() => hkPerson.id, { onDelete: 'cascade' }),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    createdAt: integer('created_at').notNull(),
    lastDeliveredAt: integer('last_delivered_at'),
    failureCount: integer('failure_count').notNull().default(0),
  },
  (t) => [uniqueIndex('hk_push_subscription_endpoint_unique').on(t.endpoint), index('hk_push_subscription_person').on(t.personId)],
);

export const schema = {
  hkMeta,
  hkPerson,
  hkRole,
  hkPersonRole,
  hkPersonPermission,
  hkInvite,
  hkSession,
  hkPairCode,
  hkPasskey,
  hkChallenge,
  hkRate,
  hkAudit,
  hkSetup,
  hkJob,
  hkPushSubscription,
};

export type HkSchema = typeof schema;
