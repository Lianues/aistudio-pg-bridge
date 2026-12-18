'use strict';

/**
 * Dynamic Model Catalog & Template Configuration
 *
 * Fetches available models from Google AI Studio's `MakerSuiteService/ListModels`
 * protobuf-JSON RPC using the user's cookies, persists both the fetched catalog
 * and user-selected template/per-model rules to `data/models-config.json`, and
 * expands enabled models for `/v1/models`, `/v1beta/models`, and the dashboard.
 */

const fs = require('node:fs');
const path = require('node:path');

const LIST_MODELS_URL =
  'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/ListModels';

const DEFAULT_ANTI_CENSOR_PREFIX = '防外审截断-';

/** AI Studio ThinkingLevel enum (matches `THINKING_LEVEL_MAP` in relay-server.js). */
const THINKING_LEVEL_LABELS = {
  1: 'low',
  2: 'medium',
  3: 'high',
  4: 'minimal',
  5: 'xhigh',
};

const THINKING_LEVEL_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh'];

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

const DEFAULT_TEMPLATES = Object.freeze({
  antiCensorEnabled: true,
  antiCensorPrefix: DEFAULT_ANTI_CENSOR_PREFIX,
  includeBaseModel: true,
  defaultThinkingLevels: THINKING_LEVEL_ORDER,
});

function normalizePrefix(value) {
  if (typeof value !== 'string') return DEFAULT_ANTI_CENSOR_PREFIX;
  return value.trim();
}

function normalizeThinkingLevels(levels) {
  if (!Array.isArray(levels)) return [];
  const allowed = new Set(THINKING_LEVEL_ORDER);
  const seen = new Set();
  for (const item of levels) {
    const key = String(item || '').trim().toLowerCase();
    if (allowed.has(key)) seen.add(key);
  }
  return THINKING_LEVEL_ORDER.filter((lvl) => seen.has(lvl));
}

function normalizeTemplates(input = {}, base = DEFAULT_TEMPLATES) {
  const src = input && typeof input === 'object' ? input : {};
  const antiCensorPrefix =
    src.antiCensorPrefix !== undefined
      ? normalizePrefix(src.antiCensorPrefix)
      : normalizePrefix(base.antiCensorPrefix);
  return {
    antiCensorEnabled:
      src.antiCensorEnabled !== undefined
        ? Boolean(src.antiCensorEnabled)
        : Boolean(base.antiCensorEnabled),
    antiCensorPrefix,
    includeBaseModel:
      src.includeBaseModel !== undefined
        ? Boolean(src.includeBaseModel)
        : Boolean(base.includeBaseModel),
    defaultThinkingLevels:
      src.defaultThinkingLevels !== undefined
        ? normalizeThinkingLevels(src.defaultThinkingLevels)
        : normalizeThinkingLevels(base.defaultThinkingLevels),
  };
}

function classifyModelCategory({ id, supportedGenerationMethods, tags }) {
  const lower = String(id || '').toLowerCase();
  const tagSet = new Set(Array.isArray(tags) ? tags : []);
  const methods = new Set(Array.isArray(supportedGenerationMethods) ? supportedGenerationMethods : []);
  const supportsGen = methods.has('generateContent');

  if (
    tagSet.has(15) ||
    lower.includes('-image') ||
    lower.includes('nano-banana') ||
    lower.includes('imagen')
  ) {
    return 'image';
  }
  if (!supportsGen && (methods.has('bidiGenerateContent') || tagSet.has(18) || lower.includes('-live'))) {
    return 'live';
  }
  if (tagSet.has(16) || lower.startsWith('lyria-')) {
    return 'music';
  }
  if (lower.includes('-tts') || lower.includes('transcribe')) {
    return 'audio';
  }
  if (
    tagSet.has(19) ||
    lower.includes('antigravity') ||
    lower.includes('deep-research')
  ) {
    return 'agent';
  }
  if (supportsGen) {
    return 'text';
  }
  return 'other';
}

function isAntiCensorEligible(model) {
  if (!model) return false;
  return model.category === 'text' || model.category === 'agent';
}

/**
 * Parse the `MakerSuiteService/ListModels` protobuf-JSON response into clean model records.
 *
 * Confirmed field indices from live `ListModels` responses:
 *   [0]  name ("models/<id>")
 *   [2]  version
 *   [3]  displayName
 *   [4]  short description / alt displayName
 *   [5]  inputTokenLimit
 *   [6]  outputTokenLimit
 *   [7]  supportedGenerationMethods
 *   [38][9] rich description text (optional)
 *   [71] thinking config: [..., defaultLevelEnum @ [5], supportedLevelEnums[] @ [6]]
 *   [74] capability/modality tags (15=image, 16=music, 17=text, 18=live, 19=agent, 13=audio)
 */
function parseListModelsResponse(rawJson) {
  const list = Array.isArray(rawJson) && Array.isArray(rawJson[0])
    ? rawJson[0]
    : Array.isArray(rawJson)
      ? rawJson
      : [];

  const out = [];
  const seen = new Set();

  for (const entry of list) {
    if (!Array.isArray(entry)) continue;
    const rawName = typeof entry[0] === 'string' ? entry[0].trim() : '';
    if (!rawName) continue;
    const id = rawName.replace(/^models\//i, '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const version = typeof entry[2] === 'string' && entry[2].trim() ? entry[2].trim() : '001';
    const displayName = String(entry[3] || entry[4] || id).trim();
    const richDesc =
      Array.isArray(entry[38]) && typeof entry[38][9] === 'string' && entry[38][9].trim()
        ? entry[38][9].trim()
        : '';
    const description = richDesc || (typeof entry[4] === 'string' ? entry[4].trim() : '') || displayName;
    const inputTokenLimit =
      typeof entry[5] === 'number' && Number.isFinite(entry[5]) && entry[5] > 0 ? entry[5] : 1048576;
    const outputTokenLimit =
      typeof entry[6] === 'number' && Number.isFinite(entry[6]) && entry[6] > 0 ? entry[6] : 65536;
    const supportedGenerationMethods = Array.isArray(entry[7])
      ? entry[7].filter((m) => typeof m === 'string' && m.trim())
      : [];
    const tags = Array.isArray(entry[74])
      ? entry[74].filter((t) => typeof t === 'number' && Number.isFinite(t))
      : [];

    let defaultThinkingLevel = null;
    let supportedThinkingLevels = [];
    if (Array.isArray(entry[71])) {
      const defEnum = entry[71][5];
      if (THINKING_LEVEL_LABELS[defEnum]) {
        defaultThinkingLevel = THINKING_LEVEL_LABELS[defEnum];
      }
      if (Array.isArray(entry[71][6])) {
        const mapped = entry[71][6]
          .map((code) => THINKING_LEVEL_LABELS[code])
          .filter(Boolean);
        supportedThinkingLevels = normalizeThinkingLevels(mapped);
      }
    }

    const category = classifyModelCategory({ id, supportedGenerationMethods, tags });
    const supportsGenerateContent = supportedGenerationMethods.includes('generateContent');

    out.push({
      id,
      name: `models/${id}`,
      version,
      displayName,
      description,
      inputTokenLimit,
      outputTokenLimit,
      supportedGenerationMethods,
      supportsGenerateContent,
      tags,
      category,
      isImageModel: category === 'image',
      antiCensorEligible: isAntiCensorEligible({ category }),
      thinking: {
        supported: supportedThinkingLevels.length > 0,
        defaultLevel: defaultThinkingLevel,
        supportedLevels: supportedThinkingLevels,
      },
    });
  }

  return out;
}

/**
 * Build a default per-model config derived from the global template and upstream metadata.
 */
function buildModelConfigFromTemplate(model, templates = DEFAULT_TEMPLATES, enabled = false) {
  const tpl = normalizeTemplates(templates);
  const canAntiCensor = isAntiCensorEligible(model);
  const supported = Array.isArray(model?.thinking?.supportedLevels)
    ? model.thinking.supportedLevels
    : [];
  const levels =
    model?.category === 'image' || model?.category === 'audio' || model?.category === 'music'
      ? []
      : supported.length > 0
        ? tpl.defaultThinkingLevels.filter((lvl) => supported.includes(lvl))
        : [];
  return {
    enabled: Boolean(enabled),
    includeBase: tpl.includeBaseModel || levels.length === 0,
    antiCensor: canAntiCensor ? tpl.antiCensorEnabled : false,
    thinkingLevels: levels,
  };
}

function normalizeModelConfig(input = {}, model = null) {
  const src = input && typeof input === 'object' ? input : {};
  const canAntiCensor = model ? isAntiCensorEligible(model) : true;
  const thinkingLevels = normalizeThinkingLevels(src.thinkingLevels);
  return {
    enabled: Boolean(src.enabled),
    includeBase: src.includeBase !== undefined ? Boolean(src.includeBase) : true,
    antiCensor: canAntiCensor ? Boolean(src.antiCensor) : false,
    thinkingLevels,
  };
}

/**
 * Expand enabled models according to per-model config and template prefix.
 * Order matches the dashboard convention:
 *   1. Anti-censor wrapped text models (base + thinking variants)
 *   2. Plain text models (base + thinking variants)
 *   3. Image / other models
 */
function expandModels(rawModels = [], modelConfigs = {}, templates = DEFAULT_TEMPLATES) {
  const tpl = normalizeTemplates(templates);
  const prefix = tpl.antiCensorPrefix || DEFAULT_ANTI_CENSOR_PREFIX;

  const wrappedGroup = [];
  const plainTextGroup = [];
  const otherGroup = [];

  for (const model of rawModels) {
    const cfg = modelConfigs[model.id];
    if (!cfg || !cfg.enabled) continue;

    const includeBase = cfg.includeBase !== false;
    const levels = normalizeThinkingLevels(cfg.thinkingLevels);
    const useAntiCensor = Boolean(cfg.antiCensor && isAntiCensorEligible(model) && prefix);

    const makeEntry = (variantId, variantLabel, options = {}) => ({
      id: variantId,
      baseId: model.id,
      version: model.version || '001',
      displayName: variantLabel,
      description: model.description || `${variantLabel} via AI Studio Playground`,
      inputTokenLimit: model.inputTokenLimit || 1048576,
      outputTokenLimit: model.outputTokenLimit || 65536,
      supportedGenerationMethods:
        Array.isArray(model.supportedGenerationMethods) && model.supportedGenerationMethods.length > 0
          ? model.supportedGenerationMethods
          : ['generateContent', 'streamGenerateContent'],
      category: model.category || 'text',
      antiCensor: Boolean(options.antiCensor),
      thinkingLevel: options.thinkingLevel || null,
    });

    const variants = [];
    if (includeBase) {
      variants.push({ suffix: '', level: null, label: model.displayName });
    }
    for (const lvl of levels) {
      const cap = lvl === 'xhigh' ? 'X-High' : lvl.charAt(0).toUpperCase() + lvl.slice(1);
      variants.push({
        suffix: `-${lvl}`,
        level: lvl,
        label: `${model.displayName} (${cap} Thinking)`,
      });
    }

    if (variants.length === 0) continue;

    if (useAntiCensor) {
      for (const v of variants) {
        wrappedGroup.push(
          makeEntry(`${prefix}${model.id}${v.suffix}`, `(${prefix})${v.label}`, {
            antiCensor: true,
            thinkingLevel: v.level,
          }),
        );
      }
    }

    const targetGroup = model.isImageModel || (model.category !== 'text' && model.category !== 'agent')
      ? otherGroup
      : plainTextGroup;
    for (const v of variants) {
      targetGroup.push(
        makeEntry(`${model.id}${v.suffix}`, v.label, {
          antiCensor: false,
          thinkingLevel: v.level,
        }),
      );
    }
  }

  const out = [];
  const seen = new Set();
  for (const item of [...wrappedGroup, ...plainTextGroup, ...otherGroup]) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/**
 * Format enabled models into the compact summary string used on the dashboard:
 *   (防外审截断-)gemini-4-neon(-low/medium/high/xhigh) / ... / gemini-nano-banana-2.1
 */
function formatModelSummary(rawModels = [], modelConfigs = {}, templates = DEFAULT_TEMPLATES) {
  const tpl = normalizeTemplates(templates);
  const prefix = tpl.antiCensorPrefix || DEFAULT_ANTI_CENSOR_PREFIX;

  const wrapped = [];
  const plain = [];
  const other = [];

  for (const model of rawModels) {
    const cfg = modelConfigs[model.id];
    if (!cfg || !cfg.enabled) continue;

    const includeBase = cfg.includeBase !== false;
    const levels = normalizeThinkingLevels(cfg.thinkingLevels);
    if (!includeBase && levels.length === 0) continue;

    let label = model.id;
    if (levels.length > 0) {
      label = includeBase
        ? `${model.id}(-${levels.join('/')})`
        : `${model.id}-${levels.length === 1 ? levels[0] : `(${levels.join('/')})`}`;
    }

    if (cfg.antiCensor && isAntiCensorEligible(model) && prefix) {
      wrapped.push(`(${prefix})${label}`);
    }
    if (model.isImageModel || (model.category !== 'text' && model.category !== 'agent')) {
      other.push(label);
    } else {
      plain.push(label);
    }
  }

  return [...wrapped, ...plain, ...other].join(' / ');
}

function resolveModelsConfigPath(explicitPath, cookiesDir, projectRoot) {
  if (explicitPath !== undefined && explicitPath !== null) {
    return explicitPath ? path.resolve(explicitPath) : null;
  }
  if (process.env.MODELS_CONFIG_PATH) {
    return path.resolve(projectRoot || process.cwd(), process.env.MODELS_CONFIG_PATH);
  }
  if (cookiesDir) {
    return path.join(path.dirname(path.resolve(cookiesDir)), 'data', 'models-config.json');
  }
  return null;
}

class ModelCatalogStore {
  constructor(options = {}) {
    this.filePath = options.filePath ? path.resolve(options.filePath) : null;
    this.updatedAt = null;
    this.sourceAccountId = null;
    this.sourceAuthUser = null;
    this.rawModels = [];
    this.templates = normalizeTemplates(DEFAULT_TEMPLATES);
    this.modelConfigs = {};
    this.newModelIds = new Set();
    if (this.filePath) {
      this.load();
    }
  }

  load() {
    if (!this.filePath || !fs.existsSync(this.filePath)) return false;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return false;
      this.updatedAt = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : null;
      this.sourceAccountId = typeof parsed.sourceAccountId === 'string' ? parsed.sourceAccountId : null;
      this.sourceAuthUser =
        typeof parsed.sourceAuthUser === 'number' ? parsed.sourceAuthUser : null;
      this.templates = normalizeTemplates(parsed.templates, DEFAULT_TEMPLATES);
      this.rawModels = Array.isArray(parsed.rawModels) ? parsed.rawModels : [];
      const rawMap = new Map(this.rawModels.map((m) => [m.id, m]));
      const nextConfigs = {};
      if (parsed.modelConfigs && typeof parsed.modelConfigs === 'object') {
        for (const [id, cfg] of Object.entries(parsed.modelConfigs)) {
          nextConfigs[id] = normalizeModelConfig(cfg, rawMap.get(id) || null);
        }
      }
      this.modelConfigs = nextConfigs;
      if (Array.isArray(parsed.newModelIds)) {
        this.newModelIds = new Set(parsed.newModelIds.filter((x) => typeof x === 'string'));
      }
      return true;
    } catch (err) {
      console.warn(`[model-catalog] 读取配置失败 ${this.filePath}: ${err.message}`);
      return false;
    }
  }

  save() {
    if (!this.filePath) return null;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
    const payload = {
      updatedAt: this.updatedAt,
      sourceAccountId: this.sourceAccountId,
      sourceAuthUser: this.sourceAuthUser,
      templates: this.templates,
      newModelIds: Array.from(this.newModelIds),
      rawModels: this.rawModels,
      modelConfigs: this.modelConfigs,
    };
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: FILE_MODE });
    try {
      fs.chmodSync(tmp, FILE_MODE);
    } catch {}
    fs.renameSync(tmp, this.filePath);
    try {
      fs.chmodSync(this.filePath, FILE_MODE);
    } catch {}
    return this.filePath;
  }

  getAntiCensorPrefix() {
    return this.templates.antiCensorPrefix || DEFAULT_ANTI_CENSOR_PREFIX;
  }

  isRecommendedDefaultModel(model) {
    if (!model || !model.supportsGenerateContent) return false;
    return model.category === 'text' || model.category === 'image';
  }

  /**
   * Update the catalog with freshly fetched models from Google `ListModels`.
   * - First-ever fetch auto-applies the default template to `text` + `image` models.
   * - Subsequent refreshes preserve existing per-model selections and mark newly
   *   discovered models in `newModelIds`.
   */
  updateFromUpstream(models, meta = {}) {
    const cleanModels = Array.isArray(models) ? models : [];
    const hadPrevious = this.rawModels.length > 0;
    const prevIds = new Set(this.rawModels.map((m) => m.id));
    const nextIds = new Set(cleanModels.map((m) => m.id));

    let addedCount = 0;
    let removedCount = 0;
    const nextNewIds = new Set();

    const nextConfigs = { ...this.modelConfigs };
    for (const model of cleanModels) {
      const isNew = hadPrevious && !prevIds.has(model.id);
      if (isNew) {
        addedCount += 1;
        nextNewIds.add(model.id);
      }
      if (!nextConfigs[model.id]) {
        const autoEnable = !hadPrevious && meta.autoApplyIfEmpty !== false && this.isRecommendedDefaultModel(model);
        nextConfigs[model.id] = buildModelConfigFromTemplate(model, this.templates, autoEnable);
      } else {
        // Re-normalize against fresh upstream eligibility (e.g. if anti-censor eligibility changed)
        nextConfigs[model.id] = normalizeModelConfig(nextConfigs[model.id], model);
      }
    }

    for (const oldId of prevIds) {
      if (!nextIds.has(oldId)) removedCount += 1;
    }

    this.rawModels = cleanModels;
    this.modelConfigs = nextConfigs;
    this.newModelIds = hadPrevious ? nextNewIds : new Set();
    this.updatedAt = Date.now();
    this.sourceAccountId = meta.accountId || null;
    this.sourceAuthUser = meta.authUser ?? null;
    this.save();

    return {
      fetchedCount: cleanModels.length,
      addedCount: hadPrevious ? addedCount : cleanModels.length,
      removedCount,
    };
  }

  /**
   * Add only user-selected upstream models into the catalog.
   * - Existing models not in `models` are preserved untouched.
   * - Newly added models are initialized from the current template (enabled by default).
   * - Already-present models keep their existing per-model config while refreshing metadata.
   */
  addSelectedModels(models, meta = {}) {
    const selected = Array.isArray(models) ? models : [];
    const enableSelected = meta.enableSelected !== false;
    const rawMap = new Map(this.rawModels.map((m) => [m.id, m]));
    const nextConfigs = { ...this.modelConfigs };

    let addedCount = 0;
    let updatedCount = 0;

    for (const model of selected) {
      if (!model || typeof model !== 'object' || !model.id) continue;
      const id = String(model.id).replace(/^models\//i, '').trim();
      if (!id) continue;
      const normalizedModel = { ...model, id, name: model.name || `models/${id}` };
      const existed = rawMap.has(id);
      if (existed) {
        updatedCount += 1;
        rawMap.set(id, normalizedModel);
        if (nextConfigs[id]) {
          nextConfigs[id] = normalizeModelConfig(nextConfigs[id], normalizedModel);
        } else {
          nextConfigs[id] = buildModelConfigFromTemplate(normalizedModel, this.templates, enableSelected);
        }
      } else {
        addedCount += 1;
        rawMap.set(id, normalizedModel);
        nextConfigs[id] = buildModelConfigFromTemplate(normalizedModel, this.templates, enableSelected);
      }
      this.newModelIds.delete(id);
    }

    this.rawModels = Array.from(rawMap.values());
    this.modelConfigs = nextConfigs;
    this.updatedAt = Date.now();
    if (meta.accountId) this.sourceAccountId = meta.accountId;
    if (meta.authUser !== undefined && meta.authUser !== null) this.sourceAuthUser = meta.authUser;
    this.save();

    return {
      addedCount,
      updatedCount,
      totalCount: this.rawModels.length,
    };
  }

  removeModel(modelId) {
    const id = String(modelId || '').replace(/^models\//i, '').trim();
    if (!id) return { removed: false, state: this.getState() };
    const before = this.rawModels.length;
    this.rawModels = this.rawModels.filter((m) => m.id !== id);
    const removed = this.rawModels.length !== before;
    delete this.modelConfigs[id];
    this.newModelIds.delete(id);
    if (removed) {
      this.updatedAt = Date.now();
      this.save();
    }
    return { removed, state: this.getState() };
  }

  /**
   * Apply current template to a subset of models:
   *   - 'enabled'             : update all currently enabled models with template settings
   *   - 'recommended'         : enable text + image models using upstream-supported levels
   *   - 'text'                : enable all text models using template settings
   *   - 'image'               : enable all image models (base only, no anti-censor)
   *   - 'clear'               : disable all models
   *   - 'all_with_supported'  : enable all generateContent-capable models
   */
  applyTemplate(mode) {
    const tpl = this.templates;
    for (const model of this.rawModels) {
      const cur = this.modelConfigs[model.id] || buildModelConfigFromTemplate(model, tpl, false);
      if (mode === 'enabled') {
        if (!cur.enabled) continue;
        this.modelConfigs[model.id] = buildModelConfigFromTemplate(model, tpl, true);
      } else if (mode === 'recommended') {
        const enable = this.isRecommendedDefaultModel(model);
        this.modelConfigs[model.id] = buildModelConfigFromTemplate(model, tpl, enable);
      } else if (mode === 'text') {
        if (model.category === 'text') {
          this.modelConfigs[model.id] = buildModelConfigFromTemplate(model, tpl, true);
        }
      } else if (mode === 'image') {
        if (model.category === 'image') {
          this.modelConfigs[model.id] = buildModelConfigFromTemplate(model, tpl, true);
        }
      } else if (mode === 'all_with_supported') {
        if (model.supportsGenerateContent) {
          this.modelConfigs[model.id] = buildModelConfigFromTemplate(model, tpl, true);
        }
      } else if (mode === 'clear') {
        this.modelConfigs[model.id] = {
          ...cur,
          enabled: false,
        };
      }
    }
    if (mode === 'recommended' || mode === 'all_with_supported') {
      this.newModelIds.clear();
    }
  }

  updateConfig({ templates, modelConfigs, replaceModelConfigs = false, applyTemplateTo } = {}) {
    if (templates && typeof templates === 'object') {
      this.templates = normalizeTemplates(templates, this.templates);
    }

    const rawMap = new Map(this.rawModels.map((m) => [m.id, m]));
    if (modelConfigs && typeof modelConfigs === 'object') {
      const target = replaceModelConfigs ? {} : { ...this.modelConfigs };
      for (const [id, cfg] of Object.entries(modelConfigs)) {
        if (!cfg || typeof cfg !== 'object') continue;
        target[id] = normalizeModelConfig(
          { ...(target[id] || {}), ...cfg },
          rawMap.get(id) || null,
        );
        this.newModelIds.delete(id);
      }
      this.modelConfigs = target;
    }

    if (applyTemplateTo) {
      this.applyTemplate(String(applyTemplateTo));
    }

    this.save();
    return this.getState();
  }

  getExpandedModels() {
    return expandModels(this.rawModels, this.modelConfigs, this.templates);
  }

  getSummaryText() {
    return formatModelSummary(this.rawModels, this.modelConfigs, this.templates);
  }

  getMeta() {
    const enabledCount = this.rawModels.filter((m) => this.modelConfigs[m.id]?.enabled).length;
    const expanded = this.getExpandedModels();
    return {
      totalFetched: this.rawModels.length,
      enabledCount,
      expandedCount: expanded.length,
      updatedAt: this.updatedAt,
      sourceAccountId: this.sourceAccountId,
      sourceAuthUser: this.sourceAuthUser,
      antiCensorPrefix: this.getAntiCensorPrefix(),
      summaryText: this.getSummaryText(),
      newCount: this.newModelIds.size,
    };
  }

  getState() {
    const expandedModels = this.getExpandedModels();
    return {
      updatedAt: this.updatedAt,
      sourceAccountId: this.sourceAccountId,
      sourceAuthUser: this.sourceAuthUser,
      configPath: this.filePath,
      templates: this.templates,
      newModelIds: Array.from(this.newModelIds),
      rawModels: this.rawModels,
      modelConfigs: this.modelConfigs,
      expandedModels,
      summaryText: this.getSummaryText(),
      meta: {
        totalFetched: this.rawModels.length,
        enabledCount: this.rawModels.filter((m) => this.modelConfigs[m.id]?.enabled).length,
        expandedCount: expandedModels.length,
        newCount: this.newModelIds.size,
      },
    };
  }
}

module.exports = {
  LIST_MODELS_URL,
  DEFAULT_ANTI_CENSOR_PREFIX,
  DEFAULT_TEMPLATES,
  THINKING_LEVEL_LABELS,
  THINKING_LEVEL_ORDER,
  parseListModelsResponse,
  buildModelConfigFromTemplate,
  expandModels,
  formatModelSummary,
  resolveModelsConfigPath,
  ModelCatalogStore,
};
