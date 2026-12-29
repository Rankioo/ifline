import { extension_settings, getContext, saveMetadataDebounced } from '../../../extensions.js';
import { proxies } from '../../../openai.js';
import { SECRET_KEYS, secret_state, writeSecret } from '../../../secrets.js';
import {
    eventSource,
    event_types,
    extension_prompt_roles,
    extension_prompt_types,
    getRequestHeaders,
    reloadCurrentChat,
    saveChatConditional,
    saveSettingsDebounced,
    setExtensionPrompt,
} from '../../../../script.js';

const META_KEY = 'iflineBranches';
const ROOT_ID = 'main';
const SURFACE_ID = 'ifline/message-branch-controls';
const SURFACE_VERSION = 1;
const OVERRIDE_PROMPT_ID = 'ifline/worldbook-override';
const DIRECTION_PROMPT_ID = 'ifline/branch-direction';
const SETTINGS_KEY = 'ifline';

let dialog;
let launcher;
let surfaceRelease;
let surfaceUnavailable = false;
const modelFetchSequence = { connection: 0, custom: 0 };
const modelFetchStatus = { connection: '', custom: '' };
const selectedForCompare = new Set();

function clone(value) {
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
}

function getChatContext() {
    const context = getContext();
    const metadata = context.chatMetadata ?? context.chat_metadata;
    if (!Array.isArray(context.chat) || !metadata || typeof metadata !== 'object') return null;
    context.iflineMetadata = metadata;
    return context;
}

function makeRootLine(messages) {
    return {
        id: ROOT_ID,
        name: '主线',
        parentId: null,
        forkIndex: null,
        baseMessages: [],
        tailMessages: clone(messages),
        worldbookOverride: '',
        direction: '',
        note: '',
        tags: [],
        summary: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
}

function ensureState(context, persist = false) {
    const chat = context.chat;
    const metadata = context.iflineMetadata;
    let state = metadata[META_KEY];
    if (!state || state.version !== 1 || !Array.isArray(state.lines)) {
        state = { version: 1, activeId: ROOT_ID, lines: [makeRootLine(chat)] };
        metadata[META_KEY] = state;
        if (persist) saveMetadataDebounced();
        return state;
    }

    state.lines = state.lines.filter(line => line && typeof line === 'object' && typeof line.id === 'string');
    let root = state.lines.find(line => line?.id === ROOT_ID);
    if (!root) {
        root = makeRootLine(chat);
        state.lines.unshift(root);
    }
    for (const line of state.lines) {
        if (!Array.isArray(line.baseMessages)) line.baseMessages = [];
        if (!Array.isArray(line.tailMessages)) line.tailMessages = [];
        if (typeof line.worldbookOverride !== 'string') line.worldbookOverride = '';
        if (typeof line.direction !== 'string') line.direction = '';
        if (typeof line.note !== 'string') line.note = '';
        if (!Array.isArray(line.tags)) line.tags = [];
        if (typeof line.summary !== 'string') line.summary = '';
    }
    if (!state.lines.some(line => line.id === state.activeId)) state.activeId = ROOT_ID;
    if (persist) saveMetadataDebounced();
    return state;
}

function getActiveLine(state) {
    return state.lines.find(line => line.id === state.activeId) ?? state.lines.find(line => line.id === ROOT_ID);
}

function composeLine(line) {
    return [...clone(line.baseMessages), ...clone(line.tailMessages)];
}

function matchesBase(messages, baseMessages) {
    if (messages.length < baseMessages.length) return false;
    for (let index = 0; index < baseMessages.length; index += 1) {
        if (JSON.stringify(messages[index]) !== JSON.stringify(baseMessages[index])) return false;
    }
    return true;
}

function syncActiveLine(context, state) {
    const line = getActiveLine(state);
    if (!line) return;
    if (!matchesBase(context.chat, line.baseMessages)) {
        line.baseMessages = [];
        line.tailMessages = clone(context.chat);
    } else {
        line.tailMessages = clone(context.chat.slice(line.baseMessages.length));
    }
    line.updatedAt = Date.now();
}

function replaceChat(context, messages) {
    context.chat.length = 0;
    for (const message of clone(messages)) context.chat.push(message);
}

function makeId() {
    return globalThis.crypto?.randomUUID?.() ?? `if-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function notify(kind, message) {
    const handler = globalThis.toastr?.[kind];
    if (typeof handler === 'function') handler.call(globalThis.toastr, message, 'IF线');
}

function getLineName(line) {
    return String(line?.name || '未命名 IF 线');
}

function applyWorldbookOverridePrompt(state) {
    const line = state ? getActiveLine(state) : null;
    const override = String(line?.worldbookOverride ?? '').trim();
    const overrideValue = override
        ? [
            '【当前 IF 线的设定覆盖】',
            '以下内容是当前 IF 线采用的最新设定。若与原世界书、角色卡或此前剧情描述冲突，以这里的内容为准。只替换发生冲突的部分，其余设定继续有效。不要向用户解释这段覆盖规则。',
            '',
            override,
        ].join('\n')
        : '';
    setExtensionPrompt(
        OVERRIDE_PROMPT_ID,
        overrideValue,
        overrideValue ? extension_prompt_types.IN_PROMPT : extension_prompt_types.NONE,
        0,
        false,
        extension_prompt_roles.SYSTEM,
    );
    const direction = String(line?.direction ?? '').trim();
    const directionValue = direction
        ? `【当前 IF 线的发展方向】\n这条 IF 线从分歧点开始采用以下走向。续写时优先围绕这个方向发展，同时尊重当前设定与已发生的剧情。\n\n${direction}`
        : '';
    setExtensionPrompt(
        DIRECTION_PROMPT_ID,
        directionValue,
        directionValue ? extension_prompt_types.IN_PROMPT : extension_prompt_types.NONE,
        1,
        false,
        extension_prompt_roles.SYSTEM,
    );
}

function getLineMessages(line) {
    return [...clone(line.baseMessages ?? []), ...clone(line.tailMessages ?? [])];
}

function getMessageText(message) {
    return String(message?.mes ?? message?.message ?? '').replace(/\s+/g, ' ').trim();
}

function getLinePreview(line) {
    const text = getMessageText(getLineMessages(line).at(-1));
    return text.length > 150 ? `${text.slice(0, 147)}…` : text || '还没有后续消息';
}

function getExtensionSettings() {
    if (!extension_settings[SETTINGS_KEY] || typeof extension_settings[SETTINGS_KEY] !== 'object') {
        extension_settings[SETTINGS_KEY] = {};
    }
    const settings = extension_settings[SETTINGS_KEY];
    if (typeof settings.secondaryProfileId !== 'string') settings.secondaryProfileId = '';
    if (!['main', 'connection', 'custom'].includes(settings.apiMode)) {
        settings.apiMode = settings.secondaryProfileId ? 'connection' : 'main';
    }
    for (const key of ['connectionModel', 'customApiUrl', 'customApiModel', 'customSecretId']) {
        if (typeof settings[key] !== 'string') settings[key] = '';
    }
    if (!Array.isArray(settings.modelChoices)) settings.modelChoices = [];
    if (!settings.connectionModelLists || typeof settings.connectionModelLists !== 'object') settings.connectionModelLists = {};
    if (!settings.connectionModelByProfile || typeof settings.connectionModelByProfile !== 'object') settings.connectionModelByProfile = {};
    if (!settings.connectionSecretIdByProfile || typeof settings.connectionSecretIdByProfile !== 'object') settings.connectionSecretIdByProfile = {};
    if (!Array.isArray(settings.customApiModels)) settings.customApiModels = [];
    if (settings.secondaryProfileId && settings.connectionModel && !settings.connectionModelByProfile[settings.secondaryProfileId]) {
        settings.connectionModelByProfile[settings.secondaryProfileId] = settings.connectionModel;
    }
    return settings;
}

function getConnectionProfiles(context) {
    const service = context?.ConnectionManagerRequestService;
    if (!service || typeof service.getSupportedProfiles !== 'function') return [];
    try { return service.getSupportedProfiles(); } catch (error) {
        console.debug('[IF线] Connection Manager profiles unavailable', error);
        return [];
    }
}

async function requestAiText(prompt, responseLength = 240) {
    const context = getContext();
    const settings = getExtensionSettings();
    if (settings.apiMode === 'connection') {
        const profileId = settings.secondaryProfileId;
        if (!profileId) throw new Error('请选择一个连接管理器配置。');
        const service = context.ConnectionManagerRequestService;
        if (!service || typeof service.sendRequest !== 'function') {
            throw new Error('连接管理器不可用，请改用主 API 或自定义 API。');
        }
        const profile = service.getProfile(profileId);
        const api = service.validateProfile(profile);
        const overridePayload = settings.connectionModel.trim() ? { model: settings.connectionModel.trim() } : {};
        if (api.selected === 'openai' && api.source === 'custom') {
            const secretId = settings.connectionSecretIdByProfile[profileId];
            if (!secretId) throw new Error('请先为此连接配置填写并保存 API 密钥。');
            if (Array.isArray(secret_state?.[SECRET_KEYS.CUSTOM])
                && !getCustomSecretEntries().some(secret => secret?.id === secretId)) {
                throw new Error('此连接选择的密钥已不在酒馆密钥库中，请重新填写并保存。');
            }
            overridePayload.secret_id = secretId;
        }
        const result = await service.sendRequest(
            profileId,
            [{ role: 'user', content: prompt }],
            responseLength,
            { stream: false, includePreset: true },
            overridePayload,
        );
        return String(result?.content ?? '').trim();
    }
    if (settings.apiMode === 'custom') {
        const service = context.ChatCompletionService;
        const endpoint = settings.customApiUrl.trim();
        const model = settings.customApiModel.trim();
        if (!service || typeof service.processRequest !== 'function') throw new Error('当前酒馆版本不支持自定义聊天补全请求。');
        if (!endpoint) throw new Error('请填写自定义 API 地址。');
        if (!model) throw new Error('请填写模型 ID。');
        let parsedEndpoint;
        try { parsedEndpoint = new URL(endpoint); } catch { throw new Error('API 地址格式无效。'); }
        if (!['http:', 'https:'].includes(parsedEndpoint.protocol)) throw new Error('API 地址必须使用 HTTP 或 HTTPS。');
        const result = await service.processRequest({
            stream: false,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: responseLength,
            model,
            chat_completion_source: 'custom',
            custom_url: endpoint,
            secret_id: settings.customSecretId || undefined,
            use_sysprompt: false,
        }, {}, true);
        return String(result?.content ?? '').trim();
    }
    if (typeof context.generateQuietPrompt !== 'function') throw new Error('当前主 API 的静默生成接口不可用。');
    return String(await context.generateQuietPrompt({
        quietPrompt: prompt,
        skipWIAN: true,
        responseLength,
        removeReasoning: true,
    })).trim();
}

function makeBranchButton(element, mesid) {
    if (!element || element.querySelector('.ifline-message-button')) return () => {};
    const button = document.createElement('div');
    button.className = 'mes_btn ifline-message-button';
    button.title = `从第 ${Number(mesid) + 1} 条消息开 IF 线`;
    button.setAttribute('role', 'button');
    button.setAttribute('tabindex', '0');
    button.innerHTML = '<i class="fa-solid fa-code-branch"></i>';
    const onActivate = event => {
        event.preventDefault();
        event.stopPropagation();
        createLineFromMessage(Number(mesid));
    };
    button.addEventListener('click', onActivate);
    button.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') onActivate(event);
    });
    if (!globalThis.window?.registerButtonToSubContainer?.(Number(mesid), button)) {
        element.querySelector('.flex-container.flex1.alignitemscenter')?.appendChild(button);
    }
    return () => button.remove();
}

function mountStaticButtons() {
    if (surfaceUnavailable) return;
    document.querySelectorAll('#chat .mes').forEach(element => {
        const mesid = Number(element.getAttribute('mesid'));
        if (Number.isInteger(mesid)) makeBranchButton(element, mesid);
    });
}

function registerTauriSurface() {
    const api = globalThis.window?.__TAURITAVERN__?.api?.chatSurface;
    if (typeof api?.isManagedOwnershipRequired !== 'function' || api.isManagedOwnershipRequired() !== true) return false;

    if (api.protocolVersion !== SURFACE_VERSION || typeof api.registerParticipant !== 'function') {
        surfaceUnavailable = true;
        console.warn('[IF线] TauriTavern ChatSurface API is unavailable. Message-level branch buttons are disabled.');
        return true;
    }

    surfaceRelease = api.registerParticipant({
        id: SURFACE_ID,
        protocolVersion: SURFACE_VERSION,
        prepareContent() {},
        didMount({ element, mesid }) {
            return makeBranchButton(element, mesid);
        },
    });
    return true;
}

function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('div');
    dialog.className = 'ifline-backdrop';
    dialog.id = 'ifline-manager';
    dialog.hidden = true;
    dialog.innerHTML = `
        <section class="ifline-dialog" role="dialog" aria-modal="true" aria-labelledby="ifline-title">
            <header class="ifline-header">
                <div>
                    <h2 id="ifline-title">IF线</h2>
                    <p class="ifline-subtitle">每条线独立保存，可以从任意消息分出去。</p>
                </div>
                <button class="ifline-close" type="button" aria-label="关闭">×</button>
            </header>
            <div class="ifline-body">
              <div class="ifline-warning" hidden></div>
              <section class="ifline-ai-settings">
                <label for="ifline-api-mode">AI 功能使用</label>
                <select id="ifline-api-mode" class="text_pole ifline-api-mode">
                    <option value="main">跟随当前主 API</option>
                    <option value="connection">连接管理器配置</option>
                    <option value="custom">自定义 OpenAI 兼容 API</option>
                </select>
                <small>主 API 会沿用酒馆当前模型。其他模式只用于 IF 线摘要和走向建议。</small>
                <div class="ifline-connection-settings" hidden>
                    <label for="ifline-api-profile">连接配置</label>
                    <select id="ifline-api-profile" class="text_pole ifline-api-profile"></select>
                    <div class="ifline-connection-key-settings" hidden>
                        <label for="ifline-connection-secret">此连接的 API 密钥</label>
                        <select id="ifline-connection-secret" class="text_pole ifline-connection-secret"></select>
                        <div class="ifline-secret-save-row">
                            <input id="ifline-connection-api-key" class="text_pole" type="password" autocomplete="new-password" placeholder="输入此连接的 API 密钥">
                            <button class="ifline-save-connection-secret" type="button">保存密钥</button>
                        </div>
                        <small>用于 OpenAI 兼容的自定义连接。密钥保存在酒馆密钥库，并按连接配置单独选择。</small>
                    </div>
                    <label for="ifline-connection-model">模型 ID</label>
                    <input id="ifline-connection-model" class="text_pole ifline-model-input ifline-connection-model" type="text" list="ifline-connection-model-options" placeholder="留空沿用连接配置的模型">
                    <datalist id="ifline-connection-model-options"></datalist>
                    <div class="ifline-model-fetch-row">
                        <button class="ifline-refresh-connection-models" type="button">刷新模型列表</button>
                        <small class="ifline-connection-model-status" role="status">打开面板时自动获取</small>
                    </div>
                <small>从所选连接配置的服务端获取模型 ID，也可以手动填写。自定义连接的 API 密钥在此单独填写。</small>
                </div>
                <div class="ifline-custom-settings" hidden>
                    <label for="ifline-custom-url">API 地址</label>
                    <input id="ifline-custom-url" class="text_pole ifline-custom-url" type="url" placeholder="https://api.example.com/v1">
                    <label for="ifline-custom-model">模型 ID</label>
                    <input id="ifline-custom-model" class="text_pole ifline-model-input ifline-custom-model" type="text" list="ifline-custom-model-options" placeholder="例如 provider/model-name">
                    <datalist id="ifline-custom-model-options"></datalist>
                    <div class="ifline-model-fetch-row">
                        <button class="ifline-refresh-custom-models" type="button">刷新模型列表</button>
                        <small class="ifline-custom-model-status" role="status">填写接口后自动获取</small>
                    </div>
                    <label for="ifline-custom-secret">API 密钥</label>
                    <select id="ifline-custom-secret" class="text_pole ifline-custom-secret"></select>
                    <input id="ifline-custom-secret-label" class="text_pole" type="text" placeholder="密钥名称，可选">
                    <div class="ifline-secret-save-row">
                        <input id="ifline-custom-api-key" class="text_pole" type="password" autocomplete="new-password" placeholder="输入密钥后点保存">
                        <button class="ifline-save-secret" type="button">保存密钥</button>
                    </div>
                    <small>兼容 OpenAI Chat Completions 的接口。密钥会保存到酒馆密钥库。</small>
                </div>
              </section>
              <div class="ifline-tools">
                <button class="ifline-ai-suggestions" type="button">给我几个 IF 走向</button>
                <button class="ifline-compare-selected" type="button" disabled>对比所选线路</button>
                <button class="ifline-import" type="button">导入分支</button>
                <input class="ifline-import-file" type="file" accept="application/json,.json" hidden>
              </div>
              <small class="ifline-compare-hint">勾选两条线路后点“对比所选线路”。对比会忽略开局一轮，并按当前用户名和角色名处理 {{user}}、{{char}}。</small>
              <div class="ifline-suggestions" hidden></div>
              <div class="ifline-comparison" hidden></div>
              <section class="ifline-summary-panel" hidden>
                <div class="ifline-summary-header">
                    <div>
                        <strong>线路摘要</strong>
                        <small class="ifline-summary-line-name"></small>
                    </div>
                    <button class="ifline-summary-generate" type="button">生成摘要</button>
                </div>
                <div class="ifline-summary-content"></div>
              </section>
              <div class="ifline-list"></div>
              <section class="ifline-line-notes">
                <label for="ifline-note">当前线路备注</label>
                <textarea id="ifline-note" class="ifline-note-text" rows="3" placeholder="记录这条线的关键约定、剧情目的或待解决伏笔"></textarea>
                <label for="ifline-tags">标签</label>
                <input id="ifline-tags" class="ifline-tags-text text_pole" type="text" placeholder="用逗号分隔，例如：待探索,甜线">
              </section>
              <section class="ifline-override">
                <label for="ifline-worldbook-override">当前线路的设定覆盖</label>
                <p>作为系统提示词注入。与原世界书冲突时，要求模型优先采用这里的内容。</p>
                <textarea id="ifline-worldbook-override" class="ifline-override-text" rows="5" placeholder="例如：本 IF 线中，王都在三年前已经覆灭。若世界书或旧剧情仍描述王都存在，以这条设定为准。"></textarea>
              </section>
            </div>
            <footer class="ifline-footer">
                <button class="ifline-create-latest" type="button">从最新消息开 IF 线</button>
                <button class="ifline-done" type="button">完成</button>
            </footer>
        </section>`;
    dialog.addEventListener('click', event => {
        if (event.target === dialog || event.target.closest('.ifline-close, .ifline-done')) closeDialog();
    });
    dialog.querySelector('.ifline-create-latest').addEventListener('click', () => {
        const context = getChatContext();
        if (!context?.chat.length) {
            notify('warning', '当前聊天还没有消息。');
            return;
        }
        createLineFromMessage(context.chat.length - 1);
    });
    dialog.querySelector('.ifline-override-text').addEventListener('input', event => {
        const context = getChatContext();
        if (!context) return;
        const state = ensureState(context, true);
        const line = getActiveLine(state);
        line.worldbookOverride = event.currentTarget.value;
        line.updatedAt = Date.now();
        applyWorldbookOverridePrompt(state);
        saveMetadataDebounced();
    });
    dialog.querySelector('.ifline-note-text').addEventListener('input', event => {
        updateActiveLineField('note', event.currentTarget.value);
    });
    dialog.querySelector('.ifline-tags-text').addEventListener('change', event => {
        updateActiveLineField('tags', event.currentTarget.value.split(',').map(tag => tag.trim()).filter(Boolean));
        renderDialog();
    });
    dialog.querySelector('.ifline-api-mode').addEventListener('change', event => {
        getExtensionSettings().apiMode = event.currentTarget.value;
        saveSettingsDebounced();
        renderApiSettings(getContext());
        if (event.currentTarget.value !== 'main') refreshModelList(event.currentTarget.value);
    });
    dialog.querySelector('.ifline-api-profile').addEventListener('change', event => {
        const settings = getExtensionSettings();
        settings.secondaryProfileId = event.currentTarget.value;
        settings.connectionModel = settings.connectionModelByProfile[settings.secondaryProfileId] || '';
        saveSettingsDebounced();
        renderApiSettings(getContext());
        if (settings.secondaryProfileId) refreshModelList('connection');
    });
    dialog.querySelector('.ifline-connection-secret').addEventListener('change', event => {
        const settings = getExtensionSettings();
        const profileId = settings.secondaryProfileId;
        if (!profileId) return;
        settings.connectionSecretIdByProfile[profileId] = event.currentTarget.value;
        saveSettingsDebounced();
        refreshModelList('connection');
    });
    dialog.querySelector('.ifline-save-connection-secret').addEventListener('click', saveConnectionSecret);
    dialog.querySelector('.ifline-connection-model').addEventListener('input', event => {
        const settings = getExtensionSettings();
        settings.connectionModel = event.currentTarget.value;
        if (settings.secondaryProfileId) settings.connectionModelByProfile[settings.secondaryProfileId] = settings.connectionModel;
        rememberModel(settings.connectionModel);
        saveSettingsDebounced();
        populateModelOptions(dialog.querySelector('#ifline-connection-model-options'), settings.connectionModelLists[settings.secondaryProfileId] || [], settings.connectionModel);
    });
    dialog.querySelector('.ifline-refresh-connection-models').addEventListener('click', () => refreshModelList('connection'));
    dialog.querySelector('.ifline-custom-url').addEventListener('change', event => {
        getExtensionSettings().customApiUrl = event.currentTarget.value.trim();
        saveSettingsDebounced();
        refreshModelList('custom');
    });
    dialog.querySelector('.ifline-custom-model').addEventListener('input', event => {
        const settings = getExtensionSettings();
        settings.customApiModel = event.currentTarget.value;
        rememberModel(settings.customApiModel);
        saveSettingsDebounced();
        populateModelOptions(dialog.querySelector('#ifline-custom-model-options'), settings.customApiModels, settings.customApiModel);
    });
    dialog.querySelector('.ifline-refresh-custom-models').addEventListener('click', () => refreshModelList('custom'));
    dialog.querySelector('.ifline-custom-secret').addEventListener('change', event => {
        getExtensionSettings().customSecretId = event.currentTarget.value;
        saveSettingsDebounced();
        refreshModelList('custom');
    });
    dialog.querySelector('.ifline-save-secret').addEventListener('click', saveCustomApiSecret);
    dialog.querySelector('.ifline-ai-suggestions').addEventListener('click', generateBranchSuggestions);
    dialog.querySelector('.ifline-compare-selected').addEventListener('click', compareSelectedLines);
    dialog.querySelector('.ifline-summary-generate').addEventListener('click', () => {
        const context = getChatContext();
        if (!context) return;
        const state = ensureState(context);
        const line = getActiveLine(state);
        if (line) generateBranchSummary(line.id);
    });
    dialog.querySelector('.ifline-import').addEventListener('click', () => dialog.querySelector('.ifline-import-file').click());
    dialog.querySelector('.ifline-import-file').addEventListener('change', importBranchFile);
    document.body.appendChild(dialog);
    return dialog;
}

function listLines(state) {
    const byParent = new Map();
    for (const line of state.lines) {
        const hasParent = state.lines.some(item => item.id === line.parentId);
        const parentId = line.id === ROOT_ID ? null : hasParent ? line.parentId : ROOT_ID;
        const group = byParent.get(parentId) ?? [];
        group.push(line);
        byParent.set(parentId, group);
    }
    for (const group of byParent.values()) group.sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
    const result = [];
    const visited = new Set();
    const visit = (line, depth) => {
        if (!line || visited.has(line.id)) return;
        visited.add(line.id);
        result.push({ line, depth });
        for (const child of byParent.get(line.id) ?? []) visit(child, depth + 1);
    };
    visit(state.lines.find(line => line.id === ROOT_ID), 0);
    return result;
}

function renderDialog() {
    const currentDialog = ensureDialog();
    const list = currentDialog.querySelector('.ifline-list');
    const warning = currentDialog.querySelector('.ifline-warning');
    const overrideInput = currentDialog.querySelector('.ifline-override-text');
    const noteInput = currentDialog.querySelector('.ifline-note-text');
    const tagsInput = currentDialog.querySelector('.ifline-tags-text');
    const summaryPanel = currentDialog.querySelector('.ifline-summary-panel');
    const summaryLineName = currentDialog.querySelector('.ifline-summary-line-name');
    const summaryContent = currentDialog.querySelector('.ifline-summary-content');
    const summaryGenerate = currentDialog.querySelector('.ifline-summary-generate');
    const context = getChatContext();
    list.replaceChildren();
    const comparison = currentDialog.querySelector('.ifline-comparison');
    comparison.replaceChildren();
    comparison.hidden = true;
    warning.hidden = !surfaceUnavailable;
    warning.textContent = surfaceUnavailable ? 'TauriTavern 的消息按钮接口版本不匹配。你仍可从最新消息开线。' : '';
    renderApiSettings(getContext());

    if (!context) {
        overrideInput.value = '';
        overrideInput.disabled = true;
        noteInput.value = '';
        noteInput.disabled = true;
        tagsInput.value = '';
        tagsInput.disabled = true;
        summaryPanel.hidden = true;
        summaryContent.textContent = '';
        summaryGenerate.disabled = true;
        applyWorldbookOverridePrompt(null);
        const empty = document.createElement('p');
        empty.className = 'ifline-empty';
        empty.textContent = '请先打开一段聊天。';
        list.appendChild(empty);
        return;
    }

    const state = ensureState(context, true);
    for (const selectedId of selectedForCompare) {
        if (!state.lines.some(line => line.id === selectedId)) selectedForCompare.delete(selectedId);
    }
    syncActiveLine(context, state);
    const activeLine = getActiveLine(state);
    overrideInput.disabled = false;
    overrideInput.value = activeLine?.worldbookOverride ?? '';
    noteInput.disabled = false;
    noteInput.value = activeLine?.note ?? '';
    tagsInput.disabled = false;
    tagsInput.value = (activeLine?.tags ?? []).join(', ');
    summaryPanel.hidden = false;
    summaryLineName.textContent = activeLine ? `· ${getLineName(activeLine)}` : '';
    summaryContent.textContent = activeLine?.summary || '还没有摘要。点击“生成摘要”，让 AI 总结这条线路的关键事件、人物关系、伏笔和当前局面。';
    summaryContent.classList.toggle('is-empty', !activeLine?.summary);
    summaryGenerate.disabled = !activeLine;
    summaryGenerate.textContent = activeLine?.summary ? '重做摘要' : '生成摘要';
    applyWorldbookOverridePrompt(state);
    currentDialog.querySelector('.ifline-compare-selected').disabled = selectedForCompare.size !== 2;
    for (const { line, depth } of listLines(state)) {
        const card = document.createElement('article');
        card.className = `ifline-card${line.id === state.activeId ? ' is-active' : ''}`;
        card.dataset.lineId = line.id;
        card.style.setProperty('--ifline-indent', `${Math.min(depth * 0.5, 2)}rem`);

        const info = document.createElement('div');
        info.className = 'ifline-info';
        const title = document.createElement('strong');
        title.textContent = getLineName(line);
        info.appendChild(title);
        if (line.id === state.activeId) {
            const active = document.createElement('span');
            active.className = 'ifline-active-tag';
            active.textContent = '当前线';
            info.appendChild(active);
        }
        const description = document.createElement('small');
        description.textContent = line.id === ROOT_ID
            ? `${line.tailMessages.length} 条消息`
            : line.forkIndex === null || line.forkIndex === undefined
                ? `完整线路 · ${line.baseMessages.length + line.tailMessages.length} 条消息`
                : `从第 ${line.forkIndex + 1} 条消息分出 · ${line.baseMessages.length + line.tailMessages.length} 条消息`;
        info.appendChild(description);
        const preview = document.createElement('small');
        preview.className = 'ifline-preview';
        preview.textContent = getLinePreview(line);
        info.appendChild(preview);
        if (line.summary) {
            const summary = document.createElement('small');
            summary.className = 'ifline-summary';
            summary.textContent = `摘要预览：${line.summary}`;
            info.appendChild(summary);
        }
        if (line.tags?.length) {
            const tags = document.createElement('small');
            tags.className = 'ifline-card-tags';
            tags.textContent = `标签：${line.tags.join(' · ')}`;
            info.appendChild(tags);
        }
        card.appendChild(info);

        const actions = document.createElement('div');
        actions.className = 'ifline-actions';
        const compareLabel = document.createElement('label');
        compareLabel.className = 'ifline-compare-check';
        const compareCheck = document.createElement('input');
        compareCheck.type = 'checkbox';
        compareCheck.checked = selectedForCompare.has(line.id);
        compareCheck.addEventListener('change', () => {
            if (compareCheck.checked) {
                if (selectedForCompare.size >= 2) selectedForCompare.delete(selectedForCompare.values().next().value);
                selectedForCompare.add(line.id);
            } else selectedForCompare.delete(line.id);
            renderDialog();
        });
        compareLabel.append(compareCheck, document.createTextNode('对比'));
        actions.appendChild(compareLabel);
        const switchButton = makeActionButton(line.id === state.activeId ? '正在使用' : '切换', 'switch');
        switchButton.disabled = line.id === state.activeId;
        switchButton.addEventListener('click', () => switchLine(line.id));
        actions.appendChild(switchButton);

        const renameButton = makeActionButton('改名', 'rename');
        renameButton.addEventListener('click', () => renameLine(line.id));
        actions.appendChild(renameButton);

        if (line.id !== ROOT_ID) {
            const promoteButton = makeActionButton('设为主线', 'promote');
            promoteButton.title = '将此线提升为主线，并保留原主线';
            promoteButton.addEventListener('click', () => promoteLine(line.id));
            actions.appendChild(promoteButton);
            const forkAgainButton = makeActionButton('从分叉点再开', 'fork-again');
            forkAgainButton.disabled = sourceHasNoFork(line);
            if (forkAgainButton.disabled) forkAgainButton.title = '导入的整段线路没有原始分叉点';
            forkAgainButton.addEventListener('click', () => createSiblingFromFork(line.id));
            actions.appendChild(forkAgainButton);
        }

        const summaryButton = makeActionButton(line.summary ? '重做摘要' : '生成摘要', 'summary');
        summaryButton.addEventListener('click', () => generateBranchSummary(line.id));
        actions.appendChild(summaryButton);

        const exportButton = makeActionButton('导出', 'export');
        exportButton.addEventListener('click', () => exportBranch(line.id));
        actions.appendChild(exportButton);

        if (line.id !== ROOT_ID) {
            const hasChildren = state.lines.some(item => item.parentId === line.id);
            const deleteButton = makeActionButton('删除', 'delete');
            deleteButton.disabled = hasChildren;
            deleteButton.title = hasChildren ? '请先删除这条线下面的子线' : '删除这条 IF 线';
            deleteButton.addEventListener('click', () => deleteLine(line.id));
            actions.appendChild(deleteButton);
        }
        card.appendChild(actions);
        list.appendChild(card);
    }
}

function makeActionButton(label, action) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `ifline-action ifline-action-${action}`;
    button.textContent = label;
    return button;
}

function sourceHasNoFork(line) {
    return line.id === ROOT_ID || line.forkIndex === null || line.forkIndex === undefined || !Array.isArray(line.baseMessages);
}

function populateApiOptions(select, context) {
    const selectedId = getExtensionSettings().secondaryProfileId;
    const profiles = getConnectionProfiles(context);
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = profiles.length ? '选择连接配置' : '没有可用的连接配置';
    select.appendChild(placeholder);
    for (const profile of profiles) {
        const option = document.createElement('option');
        option.value = profile.id;
        option.textContent = profile.name || profile.id;
        select.appendChild(option);
    }
    if (selectedId && !profiles.some(profile => profile.id === selectedId)) {
        const missing = document.createElement('option');
        missing.value = selectedId;
        missing.textContent = '已保存的副 API 配置不可用';
        select.appendChild(missing);
    }
    select.value = selectedId;
}

function renderApiSettings(context) {
    if (!dialog) return;
    const settings = getExtensionSettings();
    const modeSelect = dialog.querySelector('.ifline-api-mode');
    const connectionPanel = dialog.querySelector('.ifline-connection-settings');
    const customPanel = dialog.querySelector('.ifline-custom-settings');
    modeSelect.value = settings.apiMode;
    connectionPanel.hidden = settings.apiMode !== 'connection';
    customPanel.hidden = settings.apiMode !== 'custom';
    populateApiOptions(dialog.querySelector('.ifline-api-profile'), context);
    const selectedProfile = getConnectionProfiles(context).find(profile => profile.id === settings.secondaryProfileId);
    const connectionKeyPanel = dialog.querySelector('.ifline-connection-key-settings');
    const customConnection = isCustomConnectionProfile(context, selectedProfile);
    connectionKeyPanel.hidden = !customConnection;
    populateConnectionSecretOptions(dialog.querySelector('.ifline-connection-secret'), settings.secondaryProfileId);
    dialog.querySelector('.ifline-connection-model').value = settings.connectionModel;
    dialog.querySelector('.ifline-connection-model').placeholder = selectedProfile?.model
        ? `留空沿用「${selectedProfile.model}」`
        : '留空沿用连接配置的模型';
    populateModelOptions(
        dialog.querySelector('#ifline-connection-model-options'),
        settings.connectionModelLists[settings.secondaryProfileId] || [],
        settings.connectionModel || selectedProfile?.model || '',
    );
    dialog.querySelector('.ifline-connection-model-status').textContent = modelFetchStatus.connection
        || (settings.connectionModelLists[settings.secondaryProfileId]?.length
            ? `已缓存 ${settings.connectionModelLists[settings.secondaryProfileId].length} 个模型，打开面板时会刷新`
            : '打开面板时自动获取');
    dialog.querySelector('.ifline-custom-url').value = settings.customApiUrl;
    dialog.querySelector('.ifline-custom-model').value = settings.customApiModel;
    populateModelOptions(dialog.querySelector('#ifline-custom-model-options'), settings.customApiModels, settings.customApiModel);
    dialog.querySelector('.ifline-custom-model-status').textContent = modelFetchStatus.custom
        || (settings.customApiModels.length ? `已缓存 ${settings.customApiModels.length} 个模型，打开面板时会刷新` : '填写接口后自动获取');
    populateSecretOptions(dialog.querySelector('.ifline-custom-secret'));
    dialog.querySelector('.ifline-custom-secret').value = settings.customSecretId;
}

function isCustomConnectionProfile(context, profile) {
    const service = context?.ConnectionManagerRequestService;
    if (!profile || typeof service?.validateProfile !== 'function') return false;
    try {
        const api = service.validateProfile(profile);
        return api.selected === 'openai' && api.source === 'custom';
    } catch {
        return false;
    }
}

function populateConnectionSecretOptions(select, profileId) {
    if (!select) return;
    const selectedId = getExtensionSettings().connectionSecretIdByProfile[profileId] || '';
    const saved = getCustomSecretEntries();
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = saved.length ? '选择已保存密钥' : '请在下方输入并保存密钥';
    select.appendChild(placeholder);
    for (const secret of saved) {
        if (!secret?.id) continue;
        const option = document.createElement('option');
        option.value = secret.id;
        option.textContent = secret.label || '已保存密钥';
        select.appendChild(option);
    }
    if (selectedId && !saved.some(secret => secret?.id === selectedId)) {
        const missing = document.createElement('option');
        missing.value = selectedId;
        missing.textContent = '该连接保存的密钥已失效';
        select.appendChild(missing);
    }
    select.value = selectedId;
}

async function saveConnectionSecret() {
    const settings = getExtensionSettings();
    const profileId = settings.secondaryProfileId;
    const profile = getConnectionProfiles(getContext()).find(item => item.id === profileId);
    const input = dialog?.querySelector('#ifline-connection-api-key');
    const button = dialog?.querySelector('.ifline-save-connection-secret');
    const key = input?.value.trim();
    if (!profileId || !profile) {
        notify('warning', '请先选择连接配置。');
        return;
    }
    if (!key) {
        notify('warning', '请先输入此连接的 API 密钥。');
        return;
    }
    button.disabled = true;
    button.textContent = '保存中…';
    try {
        const id = await writeSecret(SECRET_KEYS.CUSTOM, key, `IF线 · ${profile.name || '连接配置'}`);
        if (!id) throw new Error('酒馆没有返回密钥编号，请检查密钥库是否可用。');
        settings.connectionSecretIdByProfile[profileId] = id;
        saveSettingsDebounced();
        input.value = '';
        populateConnectionSecretOptions(dialog.querySelector('.ifline-connection-secret'), profileId);
        notify('success', '连接密钥已保存到酒馆密钥库。');
        if (settings.apiMode === 'connection') refreshModelList('connection');
    } catch (error) {
        console.error('[IF线] Failed to save connection API key', error);
        notify('error', `密钥保存失败：${error.message}`);
    } finally {
        button.disabled = false;
        button.textContent = '保存密钥';
    }
}

function populateSecretOptions(select) {
    const settings = getExtensionSettings();
    const saved = getCustomSecretEntries();
    select.replaceChildren();
    const noSecret = document.createElement('option');
    noSecret.value = '';
    noSecret.textContent = '不使用密钥（例如本地服务）';
    select.appendChild(noSecret);
    for (const secret of saved) {
        if (!secret?.id) continue;
        const option = document.createElement('option');
        option.value = secret.id;
        option.textContent = secret.label || '已保存密钥';
        select.appendChild(option);
    }
    if (settings.customSecretId && !saved.some(secret => secret?.id === settings.customSecretId)) {
        const missing = document.createElement('option');
        missing.value = settings.customSecretId;
        missing.textContent = '已选密钥不可用';
        select.appendChild(missing);
    }
}

function getCustomSecretEntries() {
    return Array.isArray(secret_state?.[SECRET_KEYS.CUSTOM]) ? secret_state[SECRET_KEYS.CUSTOM] : [];
}

function rememberModel(value) {
    const model = String(value ?? '').trim();
    if (!model) return;
    const settings = getExtensionSettings();
    settings.modelChoices = [model, ...settings.modelChoices.filter(item => item !== model)].slice(0, 30);
}

function populateModelOptions(datalist, modelIds, currentModel = '') {
    if (!datalist) return;
    const models = new Set((Array.isArray(modelIds) ? modelIds : []).map(value => String(value).trim()).filter(Boolean));
    if (currentModel.trim()) models.add(currentModel.trim());
    datalist.replaceChildren(...[...models].map(model => {
        const option = document.createElement('option');
        option.value = model;
        return option;
    }));
}

async function fetchConnectionModelIds(context, profileId) {
    const service = context?.ConnectionManagerRequestService;
    if (!service || typeof service.getProfile !== 'function' || typeof service.validateProfile !== 'function') {
        throw new Error('连接管理器不可用。');
    }
    const profile = service.getProfile(profileId);
    const api = service.validateProfile(profile);
    let endpoint;
    let payload;
    if (api.selected === 'openai' && api.source) {
        let secretId = profile['secret-id'];
        if (api.source === 'custom') {
            secretId = getExtensionSettings().connectionSecretIdByProfile[profileId];
            if (!secretId) {
                throw new Error(`请先为连接配置「${profile.name || profileId}」填写并保存 API 密钥。`);
            }
            if (Array.isArray(secret_state?.[SECRET_KEYS.CUSTOM])
                && !getCustomSecretEntries().some(secret => secret?.id === secretId)) {
                throw new Error(`连接配置「${profile.name || profileId}」选择的密钥已不在酒馆密钥库中，请重新填写并保存。`);
            }
        }
        endpoint = '/api/backends/chat-completions/status';
        const proxy = proxies.find(item => item.name === profile.proxy);
        payload = {
            chat_completion_source: api.source,
            secret_id: secretId,
            custom_url: profile['api-url'],
            vertexai_region: profile['api-url'],
            zai_endpoint: profile['api-url'],
            siliconflow_endpoint: profile['api-url'],
            minimax_endpoint: profile['api-url'],
            pollinations_endpoint: profile['api-url'],
            reverse_proxy: proxy?.url,
            proxy_password: proxy?.password,
            custom_include_headers: profile['custom-include-headers'] || profile.custom_include_headers,
        };
    } else if (api.selected === 'textgenerationwebui' && api.type) {
        endpoint = '/api/backends/text-completions/status';
        payload = {
            api_type: api.type,
            api_server: profile['api-url'],
            secret_id: profile['secret-id'],
        };
    } else {
        throw new Error('此连接配置类型暂不支持自动读取模型列表。');
    }
    if (!profile['api-url'] && api.selected !== 'openai') throw new Error('连接配置没有填写 API 地址。');
    const response = await fetch(endpoint, {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify(payload),
        cache: 'no-store',
    });
    if (!response.ok) throw new Error(`获取模型失败（HTTP ${response.status}）。`);
    return extractModelIds(await response.json());
}

async function fetchCustomModelIds(settings) {
    const endpointUrl = settings.customApiUrl.trim();
    if (!endpointUrl) throw new Error('请先填写 API 地址。');
    if (settings.customSecretId
        && Array.isArray(secret_state?.[SECRET_KEYS.CUSTOM])
        && !getCustomSecretEntries().some(secret => secret?.id === settings.customSecretId)) {
        throw new Error('所选密钥编号在酒馆密钥库中已失效。请重新选择一个密钥，或保存新的密钥。');
    }
    let parsed;
    try { parsed = new URL(endpointUrl); } catch { throw new Error('API 地址格式无效。'); }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('API 地址必须使用 HTTP 或 HTTPS。');
    const response = await fetch('/api/backends/chat-completions/status', {
        method: 'POST',
        headers: getRequestHeaders(),
        body: JSON.stringify({
            chat_completion_source: 'custom',
            custom_url: endpointUrl,
            secret_id: settings.customSecretId || undefined,
        }),
        cache: 'no-store',
    });
    if (!response.ok) throw new Error(`获取模型失败（HTTP ${response.status}）。`);
    const data = await response.json();
    if (data?.error) throw new Error(data.message || '接口返回错误，请检查地址和密钥。');
    return extractModelIds(data);
}

function extractModelIds(data) {
    if (data?.error) throw new Error(data.message || '接口返回错误。');
    const items = Array.isArray(data) ? data
        : Array.isArray(data?.data) ? data.data
            : Array.isArray(data?.data?.data) ? data.data.data
                : Array.isArray(data?.models) ? data.models : [];
    return [...new Set(items.map(item => typeof item === 'string' ? item : item?.id).filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))];
}

async function refreshModelList(mode) {
    if (!['connection', 'custom'].includes(mode) || !dialog) return;
    const settings = getExtensionSettings();
    const requestId = ++modelFetchSequence[mode];
    const isConnection = mode === 'connection';
    const status = dialog.querySelector(isConnection ? '.ifline-connection-model-status' : '.ifline-custom-model-status');
    const button = dialog.querySelector(isConnection ? '.ifline-refresh-connection-models' : '.ifline-refresh-custom-models');
    if (!status || !button) return;
    if (isConnection && !settings.secondaryProfileId) {
        modelFetchStatus.connection = '请先选择连接配置。';
        status.textContent = modelFetchStatus.connection;
        button.disabled = false;
        return;
    }
    status.textContent = '正在获取模型列表…';
    button.disabled = true;
    try {
        const modelIds = isConnection
            ? await fetchConnectionModelIds(getContext(), settings.secondaryProfileId)
            : await fetchCustomModelIds(settings);
        if (requestId !== modelFetchSequence[mode]) return;
        if (isConnection) {
            settings.connectionModelLists[settings.secondaryProfileId] = modelIds;
            modelFetchStatus.connection = modelIds.length ? `已获取 ${modelIds.length} 个模型` : '接口未返回模型列表，可手动填写模型 ID';
            populateModelOptions(dialog.querySelector('#ifline-connection-model-options'), modelIds, settings.connectionModel);
        } else {
            settings.customApiModels = modelIds;
            modelFetchStatus.custom = modelIds.length ? `已获取 ${modelIds.length} 个模型` : '接口未返回模型列表，可手动填写模型 ID';
            populateModelOptions(dialog.querySelector('#ifline-custom-model-options'), modelIds, settings.customApiModel);
        }
        saveSettingsDebounced();
        status.textContent = modelFetchStatus[mode];
    } catch (error) {
        if (requestId !== modelFetchSequence[mode]) return;
        modelFetchStatus[mode] = `获取失败：${error.message}`;
        status.textContent = modelFetchStatus[mode];
        console.warn(`[IF线] ${mode} model list unavailable`, error);
    } finally {
        if (requestId === modelFetchSequence[mode]) button.disabled = false;
    }
}

async function saveCustomApiSecret() {
    const keyInput = dialog?.querySelector('#ifline-custom-api-key');
    const labelInput = dialog?.querySelector('#ifline-custom-secret-label');
    const button = dialog?.querySelector('.ifline-save-secret');
    const key = keyInput?.value.trim();
    if (!key) {
        notify('warning', '请先输入 API 密钥。');
        return;
    }
    button.disabled = true;
    button.textContent = '保存中…';
    try {
        const label = labelInput?.value.trim() || 'IF线自定义API';
        const id = await writeSecret(SECRET_KEYS.CUSTOM, key, label);
        if (!id) throw new Error('酒馆没有返回密钥编号，请检查密钥库是否可用。');
        getExtensionSettings().customSecretId = id;
        saveSettingsDebounced();
        keyInput.value = '';
        populateSecretOptions(dialog.querySelector('.ifline-custom-secret'));
        dialog.querySelector('.ifline-custom-secret').value = id;
        notify('success', '密钥已保存到酒馆密钥库。');
        if (getExtensionSettings().apiMode === 'custom') refreshModelList('custom');
    } catch (error) {
        console.error('[IF线] Failed to save custom API key', error);
        notify('error', `密钥保存失败：${error.message}`);
    } finally {
        button.disabled = false;
        button.textContent = '保存密钥';
    }
}

function updateActiveLineField(field, value) {
    const context = getChatContext();
    if (!context) return;
    const state = ensureState(context, true);
    const line = getActiveLine(state);
    line[field] = value;
    line.updatedAt = Date.now();
    saveMetadataDebounced();
}

function formatMessagesForPrompt(messages, maxMessages = 16) {
    return messages.slice(-maxMessages).map((message, index) => {
        const speaker = message?.is_user ? '用户' : message?.is_system ? '系统' : String(message?.name || '角色');
        return `${index + 1}. ${speaker}：${getMessageText(message).slice(0, 1800)}`;
    }).join('\n');
}

async function generateBranchSummary(lineId) {
    const context = getChatContext();
    if (!context) return;
    const state = ensureState(context, true);
    const line = state.lines.find(item => item.id === lineId);
    if (!line) return;
    const button = dialog?.querySelector(`.ifline-card[data-line-id="${line.id}"] .ifline-action-summary`);
    if (button) { button.disabled = true; button.textContent = '生成中…'; }
    try {
        const prompt = [
            '请用中文把这条文字角色扮演剧情线概括成 3 到 6 句话。保留关键事件、人物关系变化、未解决伏笔和当前局面。不要添加原文没有的信息。只返回摘要。',
            `线路：${getLineName(line)}`,
            `备注：${line.note || '无'}`,
            `对话：\n${formatMessagesForPrompt(getLineMessages(line), 20)}`,
        ].join('\n\n');
        line.summary = await requestAiText(prompt, 300);
        line.updatedAt = Date.now();
        saveMetadataDebounced();
        notify('success', `已更新「${getLineName(line)}」摘要。`);
    } catch (error) {
        console.error('[IF线] Branch summary failed', error);
        notify('error', `摘要生成失败：${error.message}`);
    }
    if (dialog && !dialog.hidden) {
        const summaryPanel = dialog.querySelector('.ifline-summary-panel');
        const summaryLineName = dialog.querySelector('.ifline-summary-line-name');
        const summaryContent = dialog.querySelector('.ifline-summary-content');
        const summaryGenerate = dialog.querySelector('.ifline-summary-generate');
        if (summaryPanel && summaryContent) {
            summaryPanel.hidden = false;
            summaryLineName.textContent = `· ${getLineName(line)}`;
            summaryContent.textContent = line.summary || '还没有摘要。';
            summaryContent.classList.toggle('is-empty', !line.summary);
            summaryGenerate.disabled = false;
            summaryGenerate.textContent = line.summary ? '重做摘要' : '生成摘要';
        }
    }
    renderDialog();
}

async function generateBranchSuggestions() {
    const context = getChatContext();
    if (!context?.chat.length) {
        notify('warning', '当前聊天还没有可供参考的内容。');
        return;
    }
    const button = dialog.querySelector('.ifline-ai-suggestions');
    const container = dialog.querySelector('.ifline-suggestions');
    button.disabled = true;
    button.textContent = '构思中…';
    container.hidden = false;
    container.textContent = '正在根据最近剧情构思不同走向…';
    try {
        const result = await requestAiText([
            '根据下面的角色扮演剧情，提出 3 个明显不同、合理且能推动故事的 IF 分支方向。每个方向写成一行，格式为“短标题 | 一句话描述”。只返回这 3 行，不要编号或补充说明。',
            `最近剧情：\n${formatMessagesForPrompt(context.chat, 12)}`,
        ].join('\n\n'), 320);
        const choices = result.split(/\r?\n/).map(line => line.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, '').trim())
            .filter(Boolean).slice(0, 5).map(line => {
                const separator = line.indexOf('|');
                if (separator < 0) return { name: line.slice(0, 32), direction: line };
                return { name: line.slice(0, separator).trim().slice(0, 40), direction: line.slice(separator + 1).trim() };
            }).filter(item => item.name && item.direction);
        container.replaceChildren();
        if (!choices.length) {
            container.textContent = result || '没有生成可用方向。';
            return;
        }
        for (const choice of choices) {
            const card = document.createElement('div');
            card.className = 'ifline-suggestion-card';
            const text = document.createElement('span');
            text.textContent = `${choice.name}：${choice.direction}`;
            const create = makeActionButton('按此方向开线', 'suggestion-create');
            create.addEventListener('click', () => createLineFromMessage(context.chat.length - 1, choice));
            card.append(text, create);
            container.appendChild(card);
        }
    } catch (error) {
        container.textContent = `生成失败：${error.message}`;
        console.error('[IF线] Branch suggestions failed', error);
    } finally {
        button.disabled = false;
        button.textContent = '给我几个 IF 走向';
    }
}

function compareSelectedLines() {
    const context = getChatContext();
    if (!context) return;
    const state = ensureState(context);
    const lines = [...selectedForCompare].map(id => state.lines.find(line => line.id === id)).filter(Boolean);
    if (lines.length !== 2) return;
    const container = dialog.querySelector('.ifline-comparison');
    container.replaceChildren();
    container.hidden = false;
    const snapshots = lines.map(getLineMessages);
    const starts = snapshots.map(getComparisonStartIndex);
    let comparedCount = 0;
    const remaining = snapshots.map((messages, index) => messages.length - starts[index]);
    const shortest = Math.min(...remaining);
    while (comparedCount < shortest
        && comparableMessage(snapshots[0][starts[0] + comparedCount], context) === comparableMessage(snapshots[1][starts[1] + comparedCount], context)) {
        comparedCount += 1;
    }
    const messageIndices = starts.map(start => start + comparedCount);
    const heading = document.createElement('strong');
    heading.textContent = comparedCount === shortest && remaining[0] === remaining[1]
        ? '跳过开局一轮后，两条线路当前消息相同。'
        : `跳过开局一轮后，从第 ${comparedCount + 1} 条消息开始不同。`;
    const columns = document.createElement('div');
    columns.className = 'ifline-comparison-columns';
    lines.forEach((line, index) => {
        const column = document.createElement('section');
        const title = document.createElement('h3');
        title.textContent = getLineName(line);
        const note = document.createElement('p');
        note.textContent = `备注：${line.note || '无'}${line.tags?.length ? ` · 标签：${line.tags.join('、')}` : ''}`;
        const message = document.createElement('pre');
        const currentMessage = snapshots[index][messageIndices[index]];
        const normalized = normalizeComparisonMessage(currentMessage, context);
        message.textContent = currentMessage
            ? `${normalized.name || (normalized.isUser ? context.name1 : context.name2) || (normalized.isUser ? '用户' : '角色')}：${normalized.text}`
            : '该线路在此处结束。';
        if (line.worldbookOverride) {
            const override = document.createElement('small');
            override.textContent = `设定覆盖：${line.worldbookOverride}`;
            column.appendChild(override);
        }
        column.append(title, note, message);
        columns.appendChild(column);
    });
    container.append(heading, columns);
}

function getComparisonStartIndex(messages) {
    if (!messages.length) return 0;
    // SillyTavern chats commonly begin with a character greeting before the first user turn.
    if (!messages[0]?.is_user) return 1;
    const firstUser = messages.findIndex(message => Boolean(message?.is_user));
    const firstAssistantAfterUser = messages.findIndex((message, index) => index > firstUser && !message?.is_user);
    return firstAssistantAfterUser >= 0 ? firstAssistantAfterUser + 1 : firstUser + 1;
}

function normalizeTemplateNames(value, context) {
    const userName = String(context?.name1 || 'User');
    const characterName = String(context?.name2 || 'Character');
    return String(value ?? '')
        .replace(/{{\s*user\s*}}/gi, userName)
        .replace(/{{\s*char\s*}}/gi, characterName);
}

function normalizeComparisonMessage(message, context) {
    return {
        isUser: Boolean(message?.is_user),
        name: normalizeTemplateNames(message?.name ?? '', context),
        text: normalizeTemplateNames(getMessageText(message), context),
    };
}

function comparableMessage(message, context) {
    return JSON.stringify(normalizeComparisonMessage(message, context));
}

function exportBranch(lineId) {
    const context = getChatContext();
    if (!context) return;
    const state = ensureState(context);
    const line = state.lines.find(item => item.id === lineId);
    if (!line) return;
    const file = {
        format: 'ifline-branch',
        version: 1,
        name: getLineName(line),
        messages: getLineMessages(line),
        direction: line.direction ?? '',
        worldbookOverride: line.worldbookOverride ?? '',
        note: line.note ?? '',
        tags: Array.isArray(line.tags) ? line.tags : [],
        summary: line.summary ?? '',
    };
    const blob = new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `${getLineName(line).replace(/[\\/:*?"<>|]/g, '_')}.ifline.json`;
    anchor.click();
    URL.revokeObjectURL(url);
}

async function importBranchFile(event) {
    const file = event.currentTarget.files?.[0];
    event.currentTarget.value = '';
    if (!file) return;
    try {
        const data = JSON.parse(await file.text());
        if (data?.format !== 'ifline-branch' || data.version !== 1 || !Array.isArray(data.messages) || !data.messages.every(message => message && typeof message === 'object')) {
            throw new Error('文件格式无效或版本不受支持。');
        }
        const context = getChatContext();
        if (!context) throw new Error('请先打开一段聊天。');
        const state = ensureState(context, true);
        const parent = getActiveLine(state);
        const line = {
            id: makeId(),
            name: String(data.name || file.name.replace(/\.ifline\.json$/i, '')).slice(0, 80),
            parentId: parent.id,
            forkIndex: null,
            baseMessages: [],
            tailMessages: clone(data.messages),
            direction: String(data.direction || ''),
            worldbookOverride: String(data.worldbookOverride || ''),
            note: String(data.note || ''),
            tags: Array.isArray(data.tags) ? data.tags.filter(tag => typeof tag === 'string').slice(0, 20) : [],
            summary: String(data.summary || ''),
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        state.lines.push(line);
        await saveChatConditional();
        await switchLine(line.id, { state });
        notify('success', `已导入「${line.name}」。`);
    } catch (error) {
        notify('error', `导入失败：${error.message}`);
    }
}

function openDialog() {
    ensureDialog();
    renderDialog();
    dialog.hidden = false;
    const mode = getExtensionSettings().apiMode;
    if (mode !== 'main') refreshModelList(mode);
}

function closeDialog() {
    if (dialog) dialog.hidden = true;
}

function askName(suggested) {
    const value = globalThis.prompt('给这条 IF 线起个名字', suggested);
    if (value === null) return null;
    return value.trim() || suggested;
}

async function createLineFromMessage(mesid, options = {}) {
    const context = getChatContext();
    if (!context || !Number.isInteger(mesid) || mesid < 0 || mesid >= context.chat.length) return;
    const state = ensureState(context, true);
    const name = options.name || askName(`IF ${state.lines.length}`);
    if (!name) return;

    const parent = getActiveLine(state);
    syncActiveLine(context, state);
    const line = {
        id: makeId(),
        name,
        parentId: parent.id,
        forkIndex: mesid,
        baseMessages: clone(context.chat.slice(0, mesid + 1)),
        tailMessages: [],
        worldbookOverride: parent.worldbookOverride ?? '',
        direction: String(options.direction || ''),
        note: '',
        tags: [],
        summary: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
    state.lines.push(line);
    try {
        await saveChatConditional();
        await switchLine(line.id, { state });
        notify('success', `已创建并切换到「${name}」。`);
    } catch (error) {
        console.error('[IF线] Failed to create branch', error);
        notify('error', '创建分支失败，当前聊天已保留。');
    }
}

async function createSiblingFromFork(sourceId) {
    const context = getChatContext();
    if (!context) return;
    const state = ensureState(context, true);
    const source = state.lines.find(line => line.id === sourceId);
    if (!source || source.id === ROOT_ID || source.forkIndex === null || source.forkIndex === undefined) return;
    const name = askName(`${getLineName(source)} · 新走向`);
    if (!name) return;
    const line = {
        id: makeId(),
        name,
        parentId: source.parentId || ROOT_ID,
        forkIndex: source.forkIndex,
        baseMessages: clone(source.baseMessages),
        tailMessages: [],
        worldbookOverride: source.worldbookOverride ?? '',
        direction: '',
        note: '',
        tags: [],
        summary: '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
    state.lines.push(line);
    await saveChatConditional();
    await switchLine(line.id, { state });
}

async function promoteLine(lineId) {
    const context = getChatContext();
    if (!context || lineId === ROOT_ID) return;
    const state = ensureState(context, true);
    const target = state.lines.find(line => line.id === lineId);
    const root = state.lines.find(line => line.id === ROOT_ID);
    if (!target || !root) return;
    if (!globalThis.confirm(`将「${getLineName(target)}」设为主线？当前主线会保留为一条名为“原主线”的 IF 线。`)) return;

    syncActiveLine(context, state);
    const oldRoot = clone(root);
    const promoted = clone(target);
    const promotedMessages = getLineMessages(promoted);
    const archive = {
        id: makeId(),
        name: `原主线 ${new Date().toLocaleDateString()}`,
        parentId: ROOT_ID,
        forkIndex: null,
        baseMessages: [],
        tailMessages: getLineMessages(oldRoot),
        worldbookOverride: oldRoot.worldbookOverride ?? '',
        direction: oldRoot.direction ?? '',
        note: oldRoot.note ?? '',
        tags: clone(oldRoot.tags ?? []),
        summary: oldRoot.summary ?? '',
        createdAt: Date.now(),
        updatedAt: Date.now(),
    };
    Object.assign(root, {
        parentId: null,
        forkIndex: null,
        baseMessages: [],
        tailMessages: promotedMessages,
        worldbookOverride: promoted.worldbookOverride ?? '',
        direction: promoted.direction ?? '',
        note: promoted.note ?? '',
        tags: clone(promoted.tags ?? []),
        summary: promoted.summary ?? '',
        updatedAt: Date.now(),
    });
    for (const line of state.lines) if (line.parentId === target.id) line.parentId = ROOT_ID;
    state.lines = state.lines.filter(line => line.id !== target.id);
    state.lines.push(archive);
    state.activeId = ROOT_ID;
    replaceChat(context, promotedMessages);
    applyWorldbookOverridePrompt(state);
    await saveChatConditional();
    await reloadCurrentChat();
    notify('success', `已将「${getLineName(promoted)}」设为主线，原主线已保留。`);
    renderDialog();
}

async function switchLine(lineId, options = {}) {
    const context = getChatContext();
    if (!context) return;
    const state = options.state ?? ensureState(context, true);
    const target = state.lines.find(line => line.id === lineId);
    if (!target || state.activeId === lineId) return;

    const previousId = state.activeId;
    const previousMessages = clone(context.chat);
    syncActiveLine(context, state);
    try {
        await saveChatConditional();
        state.activeId = lineId;
        replaceChat(context, composeLine(target));
        applyWorldbookOverridePrompt(state);
        await saveChatConditional();
        await reloadCurrentChat();
        closeDialog();
        renderDialog();
    } catch (error) {
        state.activeId = previousId;
        replaceChat(context, previousMessages);
        applyWorldbookOverridePrompt(state);
        try { await saveChatConditional(); } catch (saveError) { console.error('[IF线] Failed to restore chat after switch error', saveError); }
        throw error;
    }
}

function renameLine(lineId) {
    const context = getChatContext();
    if (!context) return;
    const state = ensureState(context, true);
    const line = state.lines.find(item => item.id === lineId);
    if (!line) return;
    const name = askName(getLineName(line));
    if (!name) return;
    line.name = name;
    line.updatedAt = Date.now();
    saveMetadataDebounced();
    renderDialog();
}

async function deleteLine(lineId) {
    const context = getChatContext();
    if (!context || lineId === ROOT_ID) return;
    const state = ensureState(context, true);
    const line = state.lines.find(item => item.id === lineId);
    if (!line || state.lines.some(item => item.parentId === lineId)) return;
    if (!globalThis.confirm(`删除「${getLineName(line)}」？这条线保存的后续对话会一并删除。`)) return;
    if (state.activeId === lineId) await switchLine(line.parentId || ROOT_ID, { state });
    state.lines = state.lines.filter(item => item.id !== lineId);
    saveMetadataDebounced();
    renderDialog();
}

function ensureSettingsEntry() {
    if (document.querySelector('#ifline-settings-entry')) return;
    const host = document.querySelector('#extensions_settings') ?? document.querySelector('#extensions_settings2');
    if (!host) return;
    const entry = document.createElement('div');
    entry.id = 'ifline-settings-entry';
    entry.className = 'ifline-settings-entry extension_settings';
    const label = document.createElement('strong');
    label.textContent = 'IF线管理';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'menu_button';
    button.textContent = '打开分支管理';
    button.addEventListener('click', openDialog);
    entry.append(label, button);
    host.appendChild(entry);
}

function ensureQuickEntry() {
    if (launcher?.isConnected) return;
    if (!document.body) return;
    launcher = document.createElement('button');
    launcher.id = 'ifline-quick-entry';
    launcher.className = 'ifline-quick-entry';
    launcher.type = 'button';
    launcher.title = '打开 IF 线管理';
    launcher.setAttribute('aria-label', '打开 IF 线管理');
    launcher.innerHTML = '<i class="fa-solid fa-code-branch" aria-hidden="true"></i><span>IF线</span>';
    launcher.addEventListener('click', openDialog);
    document.body.appendChild(launcher);
}

function refreshCurrentLine() {
    const context = getChatContext();
    if (!context) {
        applyWorldbookOverridePrompt(null);
        return;
    }
    if (!context.iflineMetadata[META_KEY]) {
        applyWorldbookOverridePrompt(null);
        return;
    }
    const state = ensureState(context);
    syncActiveLine(context, state);
    applyWorldbookOverridePrompt(state);
    saveMetadataDebounced();
    if (dialog && !dialog.hidden) renderDialog();
}

export function activateIfLine() {
    ensureSettingsEntry();
    ensureQuickEntry();
    setTimeout(ensureSettingsEntry, 500);
    setTimeout(ensureSettingsEntry, 1500);
    setTimeout(ensureQuickEntry, 500);
    setTimeout(ensureQuickEntry, 1500);
    const managed = registerTauriSurface();
    if (!managed) {
        setTimeout(mountStaticButtons, 0);
        eventSource.on(event_types.CHAT_CHANGED, () => setTimeout(mountStaticButtons, 50));
        eventSource.on(event_types.USER_MESSAGE_RENDERED, () => setTimeout(mountStaticButtons, 0));
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => setTimeout(mountStaticButtons, 0));
    }
    eventSource.on(event_types.APP_READY, () => {
        ensureSettingsEntry();
        ensureQuickEntry();
    });
    eventSource.on(event_types.CHAT_CHANGED, () => setTimeout(refreshCurrentLine, 0));
    eventSource.on(event_types.MESSAGE_SENT, refreshCurrentLine);
    eventSource.on(event_types.MESSAGE_RECEIVED, refreshCurrentLine);
    setTimeout(refreshCurrentLine, 0);
    return () => {
        if (typeof surfaceRelease === 'function') surfaceRelease();
        else if (typeof surfaceRelease?.dispose === 'function') surfaceRelease.dispose();
        else if (typeof surfaceRelease?.unregister === 'function') surfaceRelease.unregister();
    };
}
