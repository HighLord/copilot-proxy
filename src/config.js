'use strict';

const path = require('path');

const CLIENT_INFO = Object.freeze({
  clientPlatform: 'ccmcopilot-web',
  clientAppName: 'Office',
  clientEntrypoint: 'ccmcopilot-officeweb',
  ProductCategory: 'Chat',
  clientAppType: 'Web',
  productEntryPoint: 'ChatPanel',
  deviceOS: 'Windows',
  deviceType: 'Desktop',
  clientPlatformVersion: '10',
});

// copilot.com (the consumer-facing site) identifies itself to Chathub with a different
// clientPlatform/clientEntrypoint than the M365/office.com surface above. Captured from the
// browser's own outgoing invocation frame.
const CLIENT_INFO_COPILOTCOM = Object.freeze({
  ...CLIENT_INFO,
  clientPlatform: 'copilotcom-web',
  clientEntrypoint: 'copilotcom-officeweb',
});

// Selects the clientInfo block to send based on which site a session was captured from.
// Unknown/missing sources fall back to the original copilot.cloud.microsoft identity so existing
// sessions keep behaving exactly as before.
const CLIENT_INFO_BY_SOURCE = Object.freeze({
  'copilot.cloud.microsoft': CLIENT_INFO,
  'copilot.com': CLIENT_INFO_COPILOTCOM,
});

// Same idea for the handful of URL query params that differ between the two surfaces: Copilot
// for M365 (enterprise, paid) reports a "Starter" license, while copilot.com (free consumer tier)
// reports "Free" and a different scenario id. Captured from each site's own outgoing WebSocket URL.
const CHATHUB_URL_PROFILES = Object.freeze({
  'copilot.cloud.microsoft': { licenseType: 'Starter', scenario: 'OfficeWebIncludedCopilot' },
  'copilot.com': { licenseType: 'Free', scenario: 'OfficeWebFreeConsumerCopilot' },
});

// Copied from the captured browser request. Copilot may change these at any time.
const OPTIONS_SETS = Object.freeze([
  'search_result_progress_messages_with_search_queries', 'update_textdoc_response_after_streaming',
  'deepleo_networking_timeout_10minutes_canmore', 'enable_search_result_progress_messages',
  'cwc_flux_image', 'cwc_code_interpreter', 'cwc_code_interpreter_amsfix', 'cwcfluxgptv',
  'flux_v3_gptv_enable_upload_multi_image_in_turn_wo_ch', 'gptvnorm2048',
  'cwc_code_interpreter_citation_fix', 'code_interpreter_interactive_charts',
  'cwc_code_interpreter_interactive_charts_inline_image', 'code_interpreter_matplotlib_patching',
  'cwc_fileupload_odb', 'update_memory_plugin', 'add_custom_instructions', 'cwc_flux_v3',
  'flux_v3_progress_messages', 'enable_batch_token_processing', 'enable_gg_gpt',
  'enable_inferred_memory_read', 'cwc_table_context', 'flux_v3_references',
  'flux_v3_references_entities', 'flux_v3_references_ci', 'add_filestore_filetype',
  'cwc_code_interpreter_citation_sourceannotations', 'cdxcwc_code_interpreter_hallucinated_url_filter',
  'flux_v3_image_gen_enable_dimensions', 'flux_v3_image_gen_enable_non_watermarked_storage',
  'flux_v3_image_gen_enable_icon_dimensions', 'flux_v3_image_gen_enable_system_text_with_params',
  'flux_v3_image_gen_enable_designer_dimensions_meta_prompting_in_system_prompts',
  'flux_v3_image_gen_enable_story', 'rich_responses', 'enable_strongly_typed_bing_grounding_conversion',
  'web_search_citations_answer_cards', 'pages_citations', 'pages_citations_multiturn',
]);

const ALLOWED_MESSAGE_TYPES = Object.freeze([
  'Chat', 'Suggestion', 'InternalSearchQuery', 'Disengaged', 'InternalLoaderMessage', 'Progress',
  'GeneratedCode', 'RenderCardRequest', 'AdsQuery', 'SemanticSerp', 'GenerateContentQuery',
  'GenerateGraphicArt', 'SearchQuery', 'ConfirmationCard', 'AuthError', 'DeveloperLogs',
  'TriggerPlugin', 'HintInvocation', 'MemoryUpdate', 'EndOfRequest', 'TriggerConfirmation',
  'ResumeInvokeAction', 'ResumeUserInputRequest', 'TriggerUserInputRequest', 'EscapeHatch',
  'TriggerPluginAuth', 'ResumePluginAuth', 'SideBySide', 'ReferencesListComplete',
  'CompleteExtension', 'TriggerExtension', 'SwitchRespondingEndpoint', 'PromotedCapabilities',
  'NetworkInfo', 'BillingInfo',
]);

module.exports = Object.freeze({
  PORT: Number(process.env.PORT ?? 3000),
  // Optional secret for /api/admin/*. When unset, any signed-in user may edit admin settings.
  ADMIN_API_KEY: process.env.ADMIN_API_KEY ?? '',
  DATA_DIR: path.resolve(process.env.DATA_DIR ?? path.join(__dirname, '..', 'data')),
  // COPILOT_MOCK=1 swaps the Copilot WebSocket and the login flow for local fakes.
  MOCK: process.env.COPILOT_MOCK === '1',
  // COPILOT_DEBUG_FRAMES=1 writes every SignalR frame to DATA_DIR/debug/*.jsonl (access_token is never logged).
  DEBUG_FRAMES: process.env.COPILOT_DEBUG_FRAMES === '1',
  VARIANTS: process.env.COPILOT_VARIANTS ?? '',
  TIME_ZONE: process.env.COPILOT_TIME_ZONE ?? 'UTC',
  TIME_ZONE_OFFSET: Number(process.env.COPILOT_TIME_ZONE_OFFSET ?? 0),

  CHATHUB_BASE_URL: 'wss://substrate.office.com/m365Copilot/Chathub',
  // Both copilot.cloud.microsoft and copilot.com connect to the same Chathub WebSocket host, but
  // each must present its own site as the WebSocket Origin header. Keyed by session.source
  // (see authManager.getSession / identity.inspectToken); ORIGIN below stays the default for any
  // code (e.g. historyClient.js's copilot.cloud.microsoft-only serverFn calls) that only ever
  // talks to the one site.
  ORIGIN: 'https://copilot.cloud.microsoft',
  CHATHUB_ORIGINS: Object.freeze({
    'copilot.cloud.microsoft': 'https://copilot.cloud.microsoft',
    'copilot.com': 'https://copilot.com',
  }),
  // copilot.com's Chathub access_token is an encrypted JWE: its claims (including `exp`) cannot be
  // read server-side, so a captured copilot.com session is given this fixed lifetime instead.
  // Copilot itself remains the authority on whether the token actually still works; this only
  // controls when the proxy asks the user to re-capture a session via the extension.
  JWE_SESSION_TTL_SECONDS: Number(process.env.COPILOT_JWE_TOKEN_TTL_SECONDS) || 3600,
  USER_AGENT:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36',

  REQUEST_TIMEOUT_MS: 120_000,
  TOKEN_EXPIRY_SKEW_SECONDS: 60,

  // ---- API for external tools (OpenAI- and Anthropic-compatible, served under /v1) ----

  API_MAX_CONCURRENT_PER_USER: 3,
  API_MAX_KEYS_PER_USER: 10,
  // Copilot features a harness must not trigger: its code sandbox, and the memory writer/reader
  // (so harness traffic never ends up in, or draws on, the person's own Copilot memory).
  API_DISABLED_OPTIONS_PATTERN: /code_interpreter|^update_memory_plugin$|^enable_inferred_memory_read$/,
  SSE_HEARTBEAT_MS: 15_000,

  // ---- Agent Coder ----
  // The custom agent created by the user. Used when the UI toggle is set to "Agent Coder".
  CODER_AGENT: process.env.COPILOT_CODER_AGENT ?? 'T_b79f21c7-24cb-fa4d-48b8-f7052bea670c.d2fa365c-c4f6-41e1-89e7-d545851e9850.gpt.51b2ee5c-db4d-4378-b9f6-3bde7a6865d6@MOS3',
  // Copilot identifies a 3P declarative agent with a Teams app id that is not part of the agent id itself
  // (captured from the browser's echoed gptIdentifiers). Override it when COPILOT_CODER_AGENT points at another agent.
  CODER_AGENT_TEAMS_APP_ID: process.env.COPILOT_CODER_AGENT_TEAMS_APP_ID ?? '40aa822c-7728-47b6-93b0-ebb4d45bdebf',
  CODER_AGENT_COMPLIANT_NAME: '3PDeclarativeAgent',


  // ---- sign-in ----
  // There is no server-side browser. A Copilot session only ever arrives two ways: the browser
  // extension POSTs it to /api/auth/client, or a person pastes it (web UI or curl) to /api/auth/manual.
  // When this key is set, both routes must carry it in an x-client-key header; leave unset to trust
  // the local network.
  CLIENT_CAPTURE_KEY: process.env.COPILOT_CLIENT_KEY ?? '',

  // ---- chat-history (delete) over the _serverFn endpoint ----
  // Deleting a conversation is a serverFn call on copilot.cloud.microsoft, not a Chathub WebSocket
  // message. The route hash (serverFnIdHash) identifies the "chat-history" server function and can
  // change between Copilot builds; override via COPILOT_SERVERFN_HASH if it ever 404s.
  COPILOT_BASE_URL: 'https://copilot.cloud.microsoft',
  SERVERFN_HASH: process.env.COPILOT_SERVERFN_HASH ?? '73e9366cfbebe3976abc796ef16c0305213fd6f32aea4731837e2a1f18e54268',
  SERVERFN_HOST_CONTEXT: process.env.COPILOT_SERVERFN_HOST_CONTEXT ?? '{"clientPlatform":"web","hostName":"officeweb","appMode":"default"}',
  // Fallback x-client-eligibility for serverFn calls; the live value captured at sign-in wins.
  SERVERFN_CLIENT_ELIGIBILITY: process.env.COPILOT_SERVERFN_CLIENT_ELIGIBILITY ?? '{"isCopilotEligible":true,"cohort":"bcwaf","persona":"none","ageGroup":"none","isCopilotEnabledRegion":true,"isOptedOutByAdmin":false,"eduType":"none","isError":false,"m365CopilotAcquisitionState":"acquired","acquisitionState":"acquired","featureSet":{"uxFeatures":["CodeInterpreter","Designer","GPTV","Threads","WebGroundingControls","Pages","FileUpload"],"serverFeatures":[]},"windowsAILearningStartDate":"1970-01-01T00:00:00Z","CopilotBlockedCustomLink":"","isConsumptiveServicesDiscoverable":"false","accessToUsageBasedBilling":"true","shareSetting":"Confidential","hasAdminLedRoutingRules":false,"copilotAdminPinSetting":"Pinned"}',

  // ---- file uploads (attachments Copilot can actually read) ----
  // The Chathub chat token has no Files scope, so uploads go through Graph using the M365Chat
  // client's own refresh token (captured from MSAL at sign-in). Values copied from the browser.
  UPLOAD_CLIENT_ID: 'c0ab8ce9-e9a0-42e7-b064-33d422df41f1',
  UPLOAD_REDIRECT_URI: 'brk-multihub://outlook.office.com',
  GRAPH_BASE_URL: 'https://graph.microsoft.com/v1.0',
  LOGIN_AUTHORITY: 'https://login.microsoftonline.com',
  // Copilot's upload folder is the "copilotuploads" special folder (→ "Microsoft Copilot Chat Files").
  UPLOAD_FOLDER_PATH: 'copilotuploads',
  GRAPH_TOKEN_EXPIRY_SKEW_SECONDS: 120,

  SESSION_COOKIE_NAME: 'cp_session',
  SESSION_TTL_MS: 30 * 24 * 60 * 60 * 1000,

  SIGNALR_RECORD_SEPARATOR: '\x1e',
  SIGNALR_TYPE_UPDATE: 1,
  SIGNALR_TYPE_COMPLETION: 2,
  SIGNALR_TYPE_STREAM_COMPLETION: 3,
  SIGNALR_TYPE_INVOCATION: 4,
  SIGNALR_TYPE_PING: 6,
  SIGNALR_TYPE_CLOSE: 7,

  CLIENT_INFO,
  CLIENT_INFO_BY_SOURCE,
  CHATHUB_URL_PROFILES,
  OPTIONS_SETS,
  ALLOWED_MESSAGE_TYPES,
  ENTITY_ANNOTATION_TYPES: Object.freeze(['People', 'File', 'Event', 'Email', 'TeamsMessage']),
});
