import { buildNestedBundle } from '../buildNestedBundle';

export const agentConsoleEnUSDict: Record<string, string> = {
  navLabel: 'Remote Control',
  navSubtitle: 'Let an AI assistant or another device connect to this device.',

  // Search index titles (SettingsPage.tsx)
  'listener.sectionTitle': 'Remote Control',
  'sessions.sectionTitle': 'Connection Info',
  'lanPeers.sectionTitle': 'Connect Another Device',
  'drafts.sectionTitle': 'Team Drafts',

  // Shared role short labels (RemoteTargetSwitcher.tsx)
  'rolesShort.observer': 'View Only',
  'rolesShort.tuner': 'Tuner',
  'rolesShort.operator': 'Allow Farming',

  // Common / Loading / Error
  'common.loading': 'Loading remote control…',
  'common.loadError': 'Unable to load remote control status: {{message}}',
  'common.unknownError': 'Unknown error',
  'common.retry': 'Retry',
  'common.cancel': 'Cancel',
  'common.close': 'Close',
  'common.confirm': 'Confirm',
  'common.save': 'Save',
  'common.apply': 'Apply',
  'common.clipboardUnavailable': 'Could not copy automatically. Copy the text below instead.',

  // State A footer
  'off.footerNote':
    'Saint Quartz refills are off by default. You can adjust screenshot and emergency touch permissions once remote control is on.',

  // Block 1: Connection
  'connection.toggleTitle': 'Allow Remote Control',
  'connection.toggleSubtitleOff': 'Let an AI assistant or another device connect to this device.',
  'connection.statusWaitingLocal': 'Waiting for connection · This device only',
  'connection.statusWaitingLan': 'Waiting for connection · Local network',
  'connection.statusWaitingLanAddress': 'Waiting for connection · LAN {{address}}',
  'connection.statusControllingLocal': '{{name}} is in control · This device',
  'connection.statusControllingLan': '{{name}} is in control · Local network',
  'connection.statusControllingLanAddress': '{{name}} is in control · LAN {{address}}',
  'connection.accessScope': 'Access scope',
  'connection.scopeLan': 'LAN',
  'connection.scopeLocal': 'This Device',
  'connection.scopeSwitchedToast': 'Access scope switched to {{scope}}.',
  'connection.unknownController': 'External assistant',
  'connection.permissionTitle': 'Access Level',
  'connection.permissionObserver': 'View Only',
  'connection.permissionOperator': 'Allow Farming',
  'connection.permissionOperatorHint': 'Can only use local teams and budgets already configured here.',
  'connection.ttlTitle': 'Expires',
  'ttl.until_app_exit': 'Until app exits',
  'ttl.hours24': '1 day',
  'ttl.days7': '7 days',
  'ttl.persistent': 'Permanent',
  'connection.copyInfoBtn': 'Copy Connection Info',
  'connection.copiedBtn': 'Copied',
  'connection.copyHelper': 'Paste the connection info into an AI assistant you trust.',
  'connection.copiedToast': 'Copied. Valid until app exits.',
  'connection.copiedToastTtl.until_app_exit': 'Copied. Valid until app exits.',
  'connection.copiedToastTtl.hours24': 'Copied. Valid for 1 day.',
  'connection.copiedToastTtl.days7': 'Copied. Valid for 7 days.',
  'connection.copiedToastTtl.persistent': 'Copied. Permanent until revoked.',
  'connection.moreMethodsLabel': 'More connection options',
  'connection.collapseAdd': 'Hide',
  'connection.defaultClientLabel': 'AI Assistant',
  'connection.defaultClientLabelNumbered': 'AI Assistant {{index}}',
  'connection.defaultMcpLabel': 'MCP Assistant',
  'connection.defaultMcpLabelNumbered': 'MCP Assistant {{index}}',
  'connection.promptTemplate':
    'Connect to my FGAA Remote Control (Access: {{role}}):\nFirst-time verification link (visit once): {{connectUrl}}\nShort base URL: {{shortBaseUrl}}\nStatus URL: {{statusUrl}}\nUsage guide: {{manualUrl}}\n\nVisit the verification link once first to verify and bind your current local network IP and Wi-Fi. After that, use the short URLs directly (such as status and usage guide) without repeating the access key in the URL. Read the usage guide first, then assist me within this access level.',

  // Emergency Stop
  'emergency.stopBtn': 'Emergency Stop',
  'emergency.stoppingBtn': 'Stopping…',
  'emergency.stoppedToast': 'Task stopped and external control reclaimed.',

  // More methods sheet & modals
  'more.title': 'More Connection Options',
  'more.showQr': 'Show Connection QR Code',
  'more.showQrDesc': 'Scan from another device on the same local network',
  'more.copyMcp': 'Copy MCP Config',
  'more.copyMcpDesc': 'Paste into Claude, Codex, or Cursor',
  'more.pairDevice': 'Connect Another Device',
  'more.pairDeviceDesc': 'Find FGAA devices on the same local network automatically',
  'more.webhook': 'Event Webhook',
  'more.webhookDesc': 'Set a local callback URL for alerts and completion notices',
  'more.webhookDescConfigured': 'Webhook URL configured',
  'more.lanConfirmTitle': 'Allow Local Network Connections?',
  'more.lanConfirmMessage':
    'This opens access to devices on your current local network. Only use on a trusted home network, never on public Wi-Fi.',
  'more.lanConfirmAction': 'Allow & Continue',
  'more.mcpCopiedToast': 'MCP config copied. Paste it into Claude, Codex, or Cursor.',
  'more.mcpCopiedToastTtl.until_app_exit': 'MCP config copied. Valid until app exits.',
  'more.mcpCopiedToastTtl.hours24': 'MCP config copied. Valid for 1 day.',
  'more.mcpCopiedToastTtl.days7': 'MCP config copied. Valid for 7 days.',
  'more.mcpCopiedToastTtl.persistent': 'MCP config copied. Permanent until revoked.',

  // Local-UI-only Event Webhook Modal
  'webhook.title': 'Event Webhook',
  'webhook.subtitle': 'Can only be edited on this device. Sends alerts when runs stall, error, or finish.',
  'webhook.urlLabel': 'Webhook URL',
  'webhook.urlPlaceholder': 'http://127.0.0.1:8080/hook',
  'webhook.hint': 'Use an http:// or https:// callback URL. Leave empty and save to disable.',
  'webhook.invalidUrl': 'Enter a valid http:// or https:// URL.',
  'webhook.clearBtn': 'Clear',
  'webhook.savedToast': 'Event webhook URL saved.',
  'webhook.clearedToast': 'Event webhook URL cleared.',

  // QR Modal
  'qr.title': 'Scan to Connect',
  'qr.subtitle': 'Scan from another device on the same local network.',
  'qr.warning': 'Do not share this QR code in public chats or with anyone you do not trust.',
  'qr.copyBtn': 'Copy Connection Info',

  // Manual copy fallback modal
  'manualCopy.title': 'Copy Connection Info Manually',
  'manualCopy.subtitle':
    'Automatic clipboard copy failed. Copy the text below and paste it into your trusted AI assistant.',
  'manualCopy.retryBtn': 'Try Copy Again',

  // LAN Pairing modal
  'pair.title': 'Connect Another Device',
  'pair.searching': 'Looking for FGAA on the same network…',
  'pair.empty': 'No FGAA devices found on this network.',
  'pair.hint': 'Both devices must be on the same local network with Remote Control turned on.',
  'pair.connectBtn': 'Connect',
  'pair.connecting': 'Connecting…',
  'pair.verifyTitle': 'Waiting for Approval',
  'pair.verifyDesc': 'Confirm the 6-digit code below matches {{name}} and tap Allow Connection.',
  'pair.verifyPermission': 'Access: {{role}}',
  'pair.waitingApproval': 'Waiting for the other device to approve…',
  'pair.pairedToast': 'Connected to {{name}}.',
  'pair.incomingTitle': 'Allow {{name}} to Connect?',
  'pair.incomingDesc': 'Verify that this code matches the other device.',
  'pair.incomingApprove': 'Allow Connection',
  'pair.incomingDeny': 'Decline',
  'pair.incomingApprovedToast': 'Allowed {{name}} to connect.',
  'pair.incomingDeniedToast': 'Connection request declined.',
  'pair.platforms.android': 'Android Phone',
  'pair.platforms.windows': 'Windows PC',
  'pair.platforms.macos': 'macOS',
  'pair.platforms.linux': 'Linux Device',

  // Block 2: Authorized
  'authorized.sectionTitle': 'Authorized',
  'authorized.addedOn': 'Added {{date}}',
  'authorized.ttl.until_app_exit': 'Until app exits',
  'authorized.ttl.hours24': 'Valid for 1 day',
  'authorized.ttl.days7': 'Valid for 7 days',
  'authorized.ttl.persistent': 'Permanent',
  'authorized.controlling': 'In control',
  'authorized.lastSeenJustNow': 'Active just now',
  'authorized.lastSeenMinutes': 'Last seen {{count}} min ago',
  'authorized.lastSeenHours': 'Last seen {{count}} hr ago',
  'authorized.lastSeenRecent': 'Recently active',
  'authorized.neverVisited': 'Not used yet',
  'authorized.pairedDevice': 'Paired device',
  'authorized.editBtnAria': 'Edit name and expiry',
  'authorized.revokeBtn': 'Revoke',
  'authorized.revokedToast': 'Revoked access for {{name}}.',
  'authorized.addConnection': 'Add Connection',

  // Edit Authorized Connection Modal
  'edit.title': 'Edit connection',
  'edit.nameLabel': 'Name',
  'edit.namePlaceholder': 'Enter connection name',
  'edit.nameRequired': 'Name cannot be empty.',
  'edit.nameTooLong': 'Name must be 64 characters or fewer.',
  'edit.ttlLabel': 'Expires',
  'edit.savedToast': 'Connection updated.',

  // Block 3: Safety
  'safety.sectionTitle': 'Safety',
  'safety.screenshotTitle': 'Allow Game Screenshots',
  'safety.screenshotDesc': 'Allow live game screenshots protected by connection and safety checks.',
  'safety.screenshotOnToast': 'Game screenshots allowed.',
  'safety.screenshotOnExistingHint':
    'Game screenshots allowed. New connections include this automatically; recreate existing connections if needed.',
  'safety.screenshotOffToast': 'Game screenshots blocked.',

  'safety.touchTitle': 'Allow Emergency Touch',
  'safety.touchDesc': 'Only interacts with the game screen while paused or stuck.',
  'safety.touchConfirmTitle': 'Enable Emergency Touch?',
  'safety.touchConfirmMessage':
    'Assistants with farming access can tap or swipe inside FGO only while paused or stuck. They cannot interact with your desktop or other apps.',
  'safety.touchConfirmAction': 'Enable',
  'safety.touchOnToast': 'Emergency touch enabled.',
  'safety.touchOnExistingHint':
    'Emergency touch enabled. New farming connections will include it; existing connections are not automatically upgraded.',
  'safety.touchOffToast': 'Emergency touch disabled.',

  'safety.sqTitle': 'Allow Saint Quartz Refills',
  'safety.sqOffDesc': 'Saint Quartz refills are currently blocked.',
  'safety.sqOnDesc': 'Farming assistants can use Saint Quartz to refill AP. Can only be turned off on this device.',
  'safety.sqConfirmTitle': 'Allow Saint Quartz Refills?',
  'safety.sqConfirmMessage':
    'Once enabled, authorized farming assistants can spend Saint Quartz to refill AP. This toggle can only be changed on this device.',
  'safety.sqConfirmAction': 'Enable',
  'safety.sqOnToast': 'Saint Quartz refills allowed.',
  'safety.sqOffToast': 'Saint Quartz refills blocked.',
  'safety.sqOffFailedToast': 'Could not disable Saint Quartz refills: {{message}}',

  // Recent Activity
  'activity.title': 'Recent Activity',
  'activity.viewMore': 'View more activity',
  'activity.modalTitle': 'Recent Activity',
  'activity.actorLocal': 'This device',
  'activity.actorExternal': 'Assistant',
  'activity.actorPeer': 'LAN device',
  'activity.eventSessionCreated': 'Created a new connection',
  'activity.eventSessionRevoked': 'Revoked a connection',
  'activity.eventMcpCreated': 'Created an MCP connection',
  'activity.eventMcpRevoked': 'Revoked an MCP connection',
  'activity.eventRunStarted': '{{actor}} started a farming run',
  'activity.eventRunPaused': '{{actor}} paused the farming run',
  'activity.eventRunResumed': '{{actor}} resumed the farming run',
  'activity.eventRunStopped': '{{actor}} stopped the farming run',
  'activity.eventScreenshot': '{{actor}} viewed a game screenshot',
  'activity.eventTouch': '{{actor}} used emergency touch',
  'activity.eventSqBlocked': 'Blocked a Saint Quartz refill request',
  'activity.eventSqUpdated': 'Updated Saint Quartz refill settings',
  'activity.eventEmergencyStop': 'Triggered emergency stop',
  'activity.eventLocalTakeover': 'Reclaimed local control',
  'activity.eventPeerPaired': 'Paired a local network device',
  'activity.eventPeerRevoked': 'Removed a local network device',
  'activity.eventStatusRead': '{{actor}} checked run status',
  'activity.eventStatusReadGrouped': '{{actor}} checked run status {{count}} times',
  'activity.eventBlockedGeneric': 'Blocked an external request from {{actor}}',
  'activity.eventErrorGeneric': 'An action from {{actor}} did not finish',
  'activity.eventGeneric': '{{actor}} accessed remote control',

  // RemoteTargetSwitcher.tsx
  'remoteTarget.label': 'Target Device',
  'remoteTarget.localInstance': 'This Device',
  'remoteTarget.remotePeer': '{{name}} · LAN Device',
  'remoteTarget.connected': 'Connected',
  'remoteTarget.disconnected': 'Disconnected',
  'remoteTarget.roleBadge': 'Role: {{role}}',
  'remoteTarget.disconnectBtn': 'Disconnect',
  'remoteTarget.profileMismatchTitle': 'Account / Server Mismatch Blocked',
  'remoteTarget.profileMismatchDesc':
    'This device ({{localProfile}} / {{localRegion}}) does not match the remote device ({{remoteProfile}} / {{remoteRegion}}). Remote writes are blocked to prevent account mix-ups.',
  'remoteTarget.localSimRemoteApplyHint':
    'Team simulation runs locally on PC; verified changes are sent to mobile between runs.',
  'remoteTarget.noPairedPeers': 'No paired LAN devices available',
  'remoteTarget.openConsoleSettings': 'Pair a Device',
};

export const agentConsoleEnUS = buildNestedBundle('agentConsole', agentConsoleEnUSDict);
