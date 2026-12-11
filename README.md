# Agentforce Chat

A set of Lightning Web Components and supporting Apex that embed an **Agentforce (Enhanced Web V2 / Messaging for In-App and Web)** agent into Experience Cloud pages with behavior the stock Embedded Service deployment cannot provide: true **inline** placement, a custom welcome screen, page-driven auto-start, conversation-triggered **Screen Flows**, and per-session **engagement analytics**.

The design works around a known Embedded Service bug: the SSE connection in native *inline* embed mode clears the chat UI. These components run the deployment in **floating mode** and then *project* the floating chat window into an on-page container using CSS, getting an inline look without tripping the bug.

---

## Table of contents

- [Architecture](#architecture)
- [Components](#components)
  - [LWC](#lwc)
  - [Apex](#apex)
  - [Custom object](#custom-object)
  - [Lightning Message Channel](#lightning-message-channel)
- [How it works](#how-it-works)
- [Configuration reference](#configuration-reference)
- [Setup and deployment](#setup-and-deployment)
- [Local development](#local-development)
- [Project layout](#project-layout)

---

## Architecture

```
Experience Cloud page
|
|-- agentforceChat  (core)
|     - loads Embedded Service Enhanced Web V2 bootstrap
|     - runs the deployment in FLOATING mode (SSE-bug workaround)
|     - projects the floating window into the inline container via CSS
|     - publishes session events  -->  Agentforce Session Channel (LMS)
|
|-- agentforceChatInlineContainer  (placement target)
|     - renders the welcome screen + input
|     - dispatches `chatstart`, registers window.__agentforceChatInlineContainer
|
|-- agentforceActivityTracker  (analytics, headless)
|     - subscribes to the LMS channel (APPLICATION_SCOPE)
|     - AgentforceActivityService.upsertSessionActivity  -->  Agentforce_Activity__c
|
|-- agentforceFlowContainer  (conversation-driven Flow)
      - subscribes to the LMS channel
      - on conversation start, renders a Screen Flow,
        passing the resolved Messaging Session Id as an input variable

|-- esdUserContextCapture  (user context, headless)
|     - ESDUserContextController.getUserContext  -->  publishes on UserContextChannel (LMS)
|     - on conversation open: ESDUserContextController.updateMessagingSession
|       --> launches the Update_Messaging_Session_User_Context flow
|
|-- esdEmbeddedMessagingPrechat  (hidden prechat, headless)
      - subscribes to UserContextChannel
      - sets hidden prechat fields (UserId, ContactId, Community_Member_Type_c)
```

The core runtime components are decoupled through the **`AgentforceSessionChannel`** Lightning Message Channel. The core component is the only publisher of session lifecycle events; the tracker and flow container are subscribers, so either can be added or removed from a page without touching the others.

---

## Components

### LWC

| Component | Exposed | Targets | Purpose |
|---|---|---|---|
| `agentforceChat` | Yes | `lightningCommunity__Page`, `Default` | Core. Boots the Embedded Service deployment, applies the floating-to-inline projection, manages session lifecycle, branding, auto-start, and publishes LMS events. Falls back to a floating FAB when no inline container is present. |
| `agentforceChatCPE` | No | (CPE) | Custom Property Editor for `agentforceChat`. Schema-driven; serializes settings into the `configJson` property. |
| `agentforceChatInlineContainer` | Yes | `lightningCommunity__Page`, `Default` | The on-page placement target. Renders the welcome screen + input, dispatches `chatstart`, and registers itself at `window.__agentforceChatInlineContainer`. |
| `agentforceChatInlineContainerCPE` | No | (CPE) | Custom Property Editor for the inline container. |
| `agentforceStartChatButton` | Yes | `lightningCommunity__Page`, `Default` | **AI Support / Search Results toggle.** Two tabs placed on the same page as the inline container; clicking a tab shows/hides the container in place (via `window.__agentforceChatInlineContainer.showContainer()` / `hideContainer()`) without navigating or tearing down the chat. Labels, colors and starting tab are configurable in Experience Builder. |
| `agentforceActivityTracker` | Yes | Community + `AppPage`, `RecordPage`, `HomePage` | Headless analytics. Subscribes to the session channel and upserts one rolling `Agentforce_Activity__c` row per session. Configurable per-event-type tracking. |
| `agentforceFlowContainer` | Yes | `lightningCommunity__Page`, `Default` | Renders a selected Screen Flow when a conversation starts, passing the conversation/session id as a Flow input variable. |
| `agentforceFlowContainerCPE` | No | (CPE) | Custom Property Editor for the flow container. Lists active Screen Flows via Apex. |
| `esdUserContextCapture` | Yes | `lightningCommunity__Page`, `Default` | Headless. Reads the running user's context (User / Contact / member type) and publishes it on `UserContextChannel`; when a conversation opens, writes the context to the Messaging Session through a flow. |
| `esdEmbeddedMessagingPrechat` | Yes | `lightningCommunity__Page`, `Default` | Headless. Waits for the Embedded Messaging SDK and the user context, then calls `prechatAPI.setHiddenPrechatFields`. |

The core component declares the `lightningCommunity__RelaxedCSP` capability, required to load the external Embedded Service bootstrap script.

> Note: bundles are authored at API 63.0-67.0; the project `sourceApiVersion` is **65.0**. Deploy to an org on a current release.

### Apex

| Class | Sharing | Public API |
|---|---|---|
| `AgentforceActivityService` | `with sharing` | `logActivity(wrapper) : Id`, `logActivities(List) : List<Id>`, `upsertSessionActivity(wrapper) : Id`, `getSessionActivities(sessionId) : List<wrapper>` *(cacheable)*, `getSessionSummary(sessionId) : Map<String,Object>` *(cacheable)* |
| `AgentforceActivityWrapper` | `with sharing` | `@AuraEnabled` DTO (`sessionId`, `eventType`, `timestamp`, `eventSource`, `eventData`, `messageCount`, `timeInChat`, `userId`, `contactId`, `sessionEndTime`, `eventCount`) plus `toSObject()` / `fromSObject()` |
| `AgentforceFlowController` | `with sharing` | `getScreenFlows() : List<FlowOption>` *(cacheable, queries `FlowDefinitionView` where `ProcessType = 'Flow'`)*, `getMessagingSessionId(conversationIdentifier) : String`; inner `FlowOption` |
| `MessagingApiService` | `without sharing` | `getTokenRequestConfig(orgId, deploymentDeveloperName) : TokenRequestConfig`; inner `TokenRequestConfig` (`orgId`, `esDeveloperName`, `capabilitiesVersion`, `platform`, `scrtUrl`) |

`MessagingApiService` is intentionally `without sharing` so guest users in Experience Cloud can obtain the token-request configuration. It returns config only; the actual Messaging API calls are made client-side. The Org Id is normalized to the 15-character form the Messaging API requires.

| `ESDUserContextController` | `without sharing` | `getUserContext() : UserContext` *(cacheable)*, `updateMessagingSession(sessionId, userId, contactId, communityMemberType, contactName)` *(starts the `Update_Messaging_Session_User_Context` flow)* |

Each class ships with a test class: `AgentforceActivityServiceTest`, `AgentforceFlowControllerTest`, `MessagingApiServiceTest`, `ESDUserContextControllerTest` (the community/guest tests skip themselves in orgs with no Experience Cloud profile or guest user).

### Custom object

**`Agentforce_Activity__c`** — one rolling record per chat session, written by `agentforceActivityTracker`.

| Field | Notes |
|---|---|
| `Messaging_Session_Id__c` | Session correlation key |
| `Event_Type__c` | `SESSION_STARTED`, `SESSION_ENDED`, `MESSAGE_SENT`, `MESSAGE_RECEIVED`, `LINK_CLICK`, ... |
| `Event_Source__c` | Originating component name |
| `Event_Data__c` | JSON payload for the event |
| `Event_Timestamp__c` | When the event occurred |
| `Event_Count__c` | Rolling count of events in the session |
| `Message_Count__c` | Rolling message count |
| `Time_In_Chat__c` | Seconds spent in chat |
| `Session_End_Time__c` | Session end timestamp |
| `Contact__c` | Related Contact (guest/known) |
| `User__c` | Related User |

Ships with the `All` list view.

### Lightning Message Channels

**`UserContextChannel`** (`isExposed=true`) carries `userId`, `contactId`, `contactName`, `communityMemberType` from `esdUserContextCapture` to `esdEmbeddedMessagingPrechat`.

**`AgentforceSessionChannel`** (`isExposed=true`) carries session events between components:

| Field | Description |
|---|---|
| `sessionId` | Unique chat session identifier |
| `eventType` | `SESSION_STARTED` / `SESSION_ENDED` / `MESSAGE_SENT` / `MESSAGE_RECEIVED` / `LINK_CLICK` / ... |
| `timestamp` | Unix timestamp of the event |
| `data` | JSON string with event-specific payload |

---

## How it works

1. **Placement.** Drop `agentforceChatInlineContainer` where the chat should appear and `agentforceChat` anywhere on the same page. On `connectedCallback`, the inline container registers itself globally; the core component detects it and switches from FAB to inline-projection mode (hiding the floating FAB).
2. **Boot.** The core component loads the Embedded Service Enhanced Web V2 bootstrap, waits for it, and initializes the deployment in **floating** mode. Initialization is resilient to SPA navigation and iframe teardown (it re-initializes after iframe removal).
3. **Welcome / start.** The container shows a customizable welcome screen and input. When the user sends the first message it dispatches `chatstart`; the core component positions the floating window over the container using CSS custom properties (the window stays in `body` to avoid fighting Embedded Service) and sends the pending message once the conversation is live.
4. **Events.** The core component registers Embedded Service events and **publishes** lifecycle/message/link events onto `AgentforceSessionChannel`.
5. **Analytics.** `agentforceActivityTracker` subscribes (`APPLICATION_SCOPE`) and upserts a single rolling `Agentforce_Activity__c` per session via `AgentforceActivityService.upsertSessionActivity` -- gated by its per-event tracking toggles.
6. **Flows.** `agentforceFlowContainer` subscribes to the same channel; when a conversation starts it resolves the conversation identifier to a Messaging Session Id (`AgentforceFlowController.getMessagingSessionId`) and renders the configured Screen Flow with that value bound to the configured input variable.

---

## Configuration reference

Each configurable component stores its settings as a JSON string in a single `configJson` property, edited through its schema-driven CPE. Keys observed in the components:

**Connection (core chat)**

| Key | Purpose |
|---|---|
| `orgId` | Salesforce Org Id |
| `deploymentDeveloperName` | Embedded Service Deployment developer name |
| `siteUrl` | Experience Site URL |
| `scrtUrl` | SCRT2 (Messaging) URL |

**Display & welcome screen**

| Key | Purpose |
|---|---|
| `displayMode` | Inline vs floating behavior |
| `showHeader` | Show/hide chat header |
| `showWelcomeScreen` | Toggle the welcome screen |
| `welcomeTitle`, `welcomeMessage` | Welcome screen copy |
| `welcomeTitleColor` | Welcome title color |
| `widthPercent`, `height` | Inline container sizing |

**Branding & gradient**

| Key | Purpose |
|---|---|
| `agentPrimaryColor` | Primary agent color |
| `sendButtonColor` | Send-button color |
| `customizeGradient` | Enable custom gradient |
| `gradientStartColor`, `gradientMidColor`, `gradientEndColor` | Gradient stops |

**Callout word styling**

| Key | Purpose |
|---|---|
| `customizeCalloutWord` | Enable callout-word styling |
| `calloutWord` | The word to emphasize |
| `calloutColor`, `calloutBold`, `calloutItalic`, `calloutFontWeight` | Callout styling |

**Auto-start from search / page context**

| Key | Purpose |
|---|---|
| `autoDetectSearchQuery` | Start chat from a search query in the URL |
| `searchPagePath`, `searchQueryParam` | Where/how to read the query |
| `searchStartsNewChat` | Whether a search starts a fresh conversation |

**Conditional display**

| Key | Purpose |
|---|---|
| `enableConditionalDisplay` | Show the component only on matching pages |
| `conditionalPathPattern`, `conditionalQueryParam` | Match conditions |

**Loading / prechat**

| Key | Purpose |
|---|---|
| `loadingMessageLine` | Loading animation copy while awaiting the agent greeting |
| `prechatEmailFieldName` | Prechat field to prefill with the running user's email |

**Flow container**

| Key | Purpose |
|---|---|
| `flowApiName` | Screen Flow to render on conversation start |
| `inputVariableName` | Flow input variable to receive the session id |
| `sendCompletionMessage` | Send a message back to chat when the flow completes |
| `completionMessage` | The completion message text |

---

## Setup and deployment

Prerequisites:

- An Agentforce / Messaging for In-App and Web **Embedded Service Deployment (Enhanced Web V2)** and an Experience Cloud site.
- For the user-context components (`esd*` / `ESDUserContextController`), these must exist in the target org **before** deploying (they are org-specific and not included here):
  - Field **`Contact.Community_Member_Type__c`** (Text or Picklist).
  - Hidden prechat fields `UserId`, `ContactId`, `Community_Member_Type` configured on the Embedded Service deployment.

  Included in this repo for that feature: the autolaunched flow **`Update_Messaging_Session_User_Context`** (finds the `Conversation` by `ConversationIdentifier`, then writes the context to the related `MessagingSession` and links the Contact on its `MessagingEndUser`) and three Text fields on MessagingSession: `UserId_String__c`, `ContactId_String__c`, `Community_Member_Type_String__c`.

  If you don't need user context, delete `lwc/esd*`, `classes/ESDUserContextController*`, `messageChannels/UserContextChannel*`, `flows/Update_Messaging_Session_User_Context*` and `objects/MessagingSession` before deploying.

```bash
# Authenticate
sf org login web --alias my-org

# Deploy everything (bottom-up dependency order is handled within force-app)
sf project deploy start --target-org my-org

# Or validate only
sf project deploy start --target-org my-org --dry-run
```

### Routing the chat to the agent

The Messaging channel needs an Omni-Channel flow that sends each new session to the Agentforce agent. A template is in [`templates/Route_To_Agentforce.flow-meta.xml`](templates/Route_To_Agentforce.flow-meta.xml): one Route Work element (service channel `sfdc_livemessage`, routing type Agentforce, plus a fallback queue). It is kept out of `force-app` because it points to org-specific records. To use it, replace `REPLACE_WITH_AGENT_LABEL`, `REPLACE_WITH_AGENT_API_NAME` and `REPLACE_WITH_FALLBACK_QUEUE_ID`, move it to `force-app/main/default/flows/`, deploy, and select it under **Messaging Settings → your channel → Omni-Channel Routing**. Building the same flow in Flow Builder takes a few minutes too.

Post-deploy, in the org:

1. Grant access to `Agentforce_Activity__c` and its fields (object + FLS) to the relevant profiles/permission sets.
2. In Experience Builder, add **Agentforce Chat Inline Container** where the chat should render and **Agentforce Chat** anywhere on the page; configure the core component's CPE with `orgId`, `deploymentDeveloperName`, `siteUrl`, `scrtUrl`.
3. (Optional) Add **Agentforce Activity Tracker** to capture analytics, and **Agentforce Flow Container** to drive a Screen Flow from the conversation.
4. (Optional) Add **Agentforce AI Support / Search Results Toggle** (`agentforceStartChatButton`) to let users show/hide the inline chat on the page.
5. (Optional) Add **esdUserContextCapture** and **esdEmbeddedMessagingPrechat** to the page to pass the logged-in user's context into the conversation. Grant the site's profiles access to `ESDUserContextController`.

If no inline container is present, the chat renders as a floating FAB.

---

## Local development

```bash
npm install

npm run lint               # eslint over aura/lwc
npm run test:unit          # sfdx-lwc-jest
npm run test:unit:coverage # with coverage
npm run prettier           # format
```

A Husky `pre-commit` hook runs `lint-staged`: Prettier on supported files, ESLint on LWC/Aura JS, and `sfdx-lwc-jest --bail --findRelatedTests` on changed LWC.

Run Apex tests against an org:

```bash
sf apex run test --target-org my-org --code-coverage --result-format human
```

---

## Project layout

```
force-app/main/default/
  classes/                         AgentforceActivityService / Wrapper, AgentforceFlowController, MessagingApiService, ESDUserContextController (+ tests)
  lwc/
    agentforceChat/                core component
    agentforceChatCPE/             core CPE
    agentforceChatInlineContainer/ placement target + welcome screen
    agentforceChatInlineContainerCPE/
    agentforceStartChatButton/     AI Support / Search Results show-hide toggle
    agentforceActivityTracker/     headless analytics
    agentforceFlowContainer/       conversation-driven Screen Flow
    agentforceFlowContainerCPE/
    esdUserContextCapture/         user context -> LMS + Messaging Session
    esdEmbeddedMessagingPrechat/   hidden prechat fields
  flows/
    Update_Messaging_Session_User_Context   writes user context to MessagingSession / MessagingEndUser
  messageChannels/
    AgentforceSessionChannel       LMS channel for session events
    UserContextChannel             LMS channel for user context
  objects/
    Agentforce_Activity__c         analytics object (11 fields, 1 list view)
    MessagingSession               3 Text fields for the user context
templates/Route_To_Agentforce      Omni-Channel routing flow template (not deployed)
config/project-scratch-def.json    scratch org definition
manifest/package.xml               deploy manifest
```

---

*Salesforce DX project, `sourceApiVersion` 65.0, no managed namespace.*
