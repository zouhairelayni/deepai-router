import { Schema } from 'effect';
import * as Rpc from 'effect/rpc/Rpc';
import * as RpcGroup from 'effect/rpc/RpcGroup';

const Text = Schema.String;
const Slug = Schema.String;
const Bool = Schema.Boolean;
const Number = Schema.Number;
const Unknown = Schema.Unknown;
const optional = Schema.optionalKey;

const ErrorStruct = Schema.Struct({
  _tag: Schema.String,
  detail: optional(Schema.String),
  message: optional(Schema.String),
  cause: optional(Unknown),
});

const Allowance = Schema.Struct({
  enabled: Bool,
  balance: optional(Text),
  granted: optional(Text),
  refreshAt: optional(Text),
});

const AccountStatus = Schema.Struct({
  signedIn: Bool,
  username: Text,
  isPro: Bool,
  cloudSyncEnabled: Bool,
  allowance: Schema.Union([Schema.Null, Allowance]),
  allowanceStale: optional(Bool),
  accountRecovery: optional(Schema.String),
});

const AccountResult = Schema.Struct({
  status: AccountStatus,
});

const ProviderAuthMethod = Schema.Struct({
  id: Slug,
  name: Text,
  type: Schema.String,
  accountEmail: optional(Text),
  description: optional(Schema.Union([Schema.Null, Text])),
});

const BrowserInteraction = Schema.Struct({
  type: Schema.Literal('browser'),
  id: Slug,
  url: Text,
  requiresConsent: Bool,
  acceptsCallback: optional(Bool),
});
const DeviceCodeInteraction = Schema.Struct({
  type: Schema.Literal('deviceCode'),
  id: Slug,
  url: Text,
  userCode: Text,
});
const TerminalInteraction = Schema.Struct({
  type: Schema.Literal('terminal'),
  id: Slug,
  output: Text,
  outputOffset: optional(Number),
  authorizationUrl: optional(Text),
});
const CredentialsInteraction = Schema.Struct({
  type: Schema.Literal('credentials'),
  id: Slug,
  fields: Schema.Array(Schema.Struct({
    name: Slug,
    label: Text,
    secret: Bool,
  })),
});
const ProviderAuthInteraction = Schema.Union([
  BrowserInteraction,
  DeviceCodeInteraction,
  TerminalInteraction,
  CredentialsInteraction,
]);

const ProviderAuthState = Schema.Struct({
  instanceId: Slug,
  phase: Schema.Literals(['idle', 'starting', 'waiting', 'verifying', 'succeeded', 'failed', 'cancelled']),
  flowId: Schema.Union([Schema.Null, Slug]),
  authorizationUrl: Schema.Union([Schema.Null, Text]),
  expiresAt: Schema.Union([Schema.Null, Text]),
  message: Schema.Union([Schema.Null, Text]),
  methods: optional(Schema.Array(ProviderAuthMethod)),
  interaction: optional(Schema.Union([Schema.Null, ProviderAuthInteraction])),
  credentialOwner: optional(Schema.Literals(['provider', 't3'])),
});

const ProviderSetupInput = Schema.Struct({ instanceId: Slug });
const ProviderAuthStartInput = Schema.Struct({
  instanceId: Slug,
  methodId: optional(Slug),
  returnUrl: optional(Text),
  callbackMode: optional(Schema.Literals(['server', 'client'])),
});
const ProviderAuthRespondInput = Schema.Struct({
  instanceId: Slug,
  flowId: Slug,
  interactionId: Slug,
  response: Schema.Union([
    Schema.Struct({ type: Schema.Literal('browser'), action: Schema.Literals(['accept', 'decline']) }),
    Schema.Struct({ type: Schema.Literal('terminal'), data: Text }),
    Schema.Struct({ type: Schema.Literal('credentials'), values: Schema.Record(Slug, Text) }),
  ]),
});
const ProviderAuthCompleteInput = Schema.Struct({
  instanceId: Slug,
  flowId: Slug,
  callbackUrl: Text,
});
const ProviderAuthCancelInput = Schema.Struct({
  instanceId: Slug,
  flowId: Slug,
});

const ProviderModel = Schema.Struct({
  slug: Text,
  name: Text,
  isCustom: Bool,
  capabilities: Schema.Union([Schema.Null, Unknown]),
  theosPerRequest: optional(Text),
  theosPerSecond: optional(Schema.Record(Text, Text)),
});
const ProviderAuthSnapshot = Schema.Struct({
  status: Schema.Literals(['authenticated', 'unauthenticated', 'unknown']),
  label: optional(Text),
  canLogout: optional(Bool),
  profileId: optional(Text),
});
const ProviderSnapshot = Schema.Struct({
  instanceId: Slug,
  driver: Slug,
  auth: ProviderAuthSnapshot,
  models: Schema.Array(ProviderModel),
});
const ProviderInstanceConfig = Schema.Struct({
  driver: Slug,
  enabled: optional(Bool),
  config: optional(Unknown),
});
const EnvironmentVariable = Schema.Struct({
  name: Text,
  value: Text,
  sensitive: optional(Bool),
});
const ProviderInstances = Schema.Record(Slug, Schema.Struct({
  driver: Slug,
  enabled: optional(Bool),
  environment: optional(Schema.Array(EnvironmentVariable)),
  config: optional(Unknown),
}));
const Settings = Schema.Struct({
  providerInstances: ProviderInstances,
});
const ServerConfigResult = Schema.Struct({
  providers: Schema.Array(ProviderSnapshot),
  settings: Settings,
});

export const DeepAIRpcGroup = RpcGroup.make(
  Rpc.make('deepai.account', {
    payload: Schema.Struct({ action: Schema.Literal('status'), refresh: optional(Bool), retryAccount: optional(Bool), focused: optional(Bool) }),
    success: AccountResult,
    error: ErrorStruct,
  }),
  Rpc.make('server.getConfig', {
    payload: Schema.Struct({}),
    success: ServerConfigResult,
    error: ErrorStruct,
  }),
  Rpc.make('provider.auth.start', {
    payload: ProviderAuthStartInput,
    success: ProviderAuthState,
    error: ErrorStruct,
  }),
  Rpc.make('provider.auth.respond', {
    payload: ProviderAuthRespondInput,
    success: ProviderAuthState,
    error: ErrorStruct,
  }),
  Rpc.make('provider.auth.complete', {
    payload: ProviderAuthCompleteInput,
    success: ProviderAuthState,
    error: ErrorStruct,
  }),
  Rpc.make('provider.auth.cancel', {
    payload: ProviderAuthCancelInput,
    success: ProviderAuthState,
    error: ErrorStruct,
  }),
  Rpc.make('provider.auth.logout', {
    payload: ProviderSetupInput,
    success: ProviderAuthState,
    error: ErrorStruct,
  }),
  Rpc.make('provider.auth.subscribe', {
    payload: ProviderSetupInput,
    success: ProviderAuthState,
    error: ErrorStruct,
    stream: true,
  }),
);
