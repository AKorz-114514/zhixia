// @ts-nocheck
import { BrowserWindow, dialog } from 'electron'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  existsSync,
  unlinkSync
} from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  emptyMetadata,
  type Block,
  type BlockType,
  type NoteMetadata,
  type NotePackageData,
  type NoteSummary,
  type SourceRecord,
  type SourceRef
} from '../core/types'
import { newBlockId, newNoteId, newSourceId, nowIso } from '../core/ids'
import { createNoteManifest } from '../core/types'
import { forkNotPackage, readNotPackage, writeNotPackage } from '../core/not-package'
import { SearchIndex } from '../core/search'
import type { SearchFilters, SearchOptions, SearchResult } from '../core/search'
import { planImportBatch, fingerprintBytes } from '../core/batch'
import { scoreSimilarNotes } from '../core/similar'
import { mergeSearchResults, runSearchExpand } from '../core/ai/search-expand'
import type { SimilarityNote } from '../core/similar'
import type { KnowledgeGraphData } from '../core/graph'
import { buildReviewPlan, scheduleReview } from '../core/review'
import type { ReviewGrade, ReviewGradeResult, ReviewPlan } from '../core/types'
import { renderQuizHtml } from '../core/export/quiz-html'
import { selectExportPackage } from '../core/export/selection'
import { normalizeExportTemplate } from '../core/export/template'
import { mergeNotePackages, splitNotePackages } from '../core/note-ops'
import { buildMistakeBlocks } from '../core/mistake'
import { gradeSubjectiveQuiz } from '../core/ai/quiz-subjective'
import { generateDiagram as runGenerateDiagram } from '../core/ai/diagram'
import {
  detectImportKind,
  fetchWebPage,
  parseDocx,
  parseHtml,
  parseImage,
  parsePdf,
  parseText,
  placeholderImport,
  ImportError
} from '../core/importers'
import { cleanText, type ParsedImport } from '../core/importers/types'
import { applyAsrTranscript, applyOcrPages, stripOcrMarkup } from '../core/importers/media'
import { createSitePlanState, parseRobotsTxt, planSitePages } from '../core/importers/site'
import { extractSubtitleTracks, isSubtitleUrl, parseSubtitles } from '../core/importers/video'
import type { RobotsRules } from '../core/importers/site'
import { detectLocalOcr, recognizeImageLocal } from '../core/importers/local-ocr'
import { parsePageSelection, renderPdfPagesToPng } from '../core/importers/pdf-pages'
import { rescuePdfMathPages } from '../core/importers/pdf-math'
import { fetchVideoUrl, isVideoPageUrl } from '../core/importers/video-url'
import { recognizeFile, transcribeFile } from '../core/ai/deepseek-tools'
import { DeepSeekProvider } from '../core/ai/deepseek'
import { MockProvider } from '../core/ai/mock'
import { materializeEnrichment, runIngestNormalize } from '../core/ai/gateway'
import { buildReorganizedPackage, collectReorganizeInput } from '../core/ai/reorganize'
import type { AiCorrection } from '../core/ai/schema'
import { verifyNote as runVerifyNote, type VerificationResult } from '../core/verify'
import { generateQuiz as runGenerateQuiz, gradeQuiz as runGradeQuiz, normalizeQuizMode, normalizeQuizPreset, QUIZ_MULTI_SOURCE_TITLE, type Quiz, type QuizAnswer, type QuizGrade, type QuizSource } from '../core/quiz'
import { extractQuizFromSources } from '../core/quiz-extract'
import { searchWeb } from '../core/web-search'
import { ProviderError, type ChatResponse, type ProviderAdapter } from '../core/ai/types'
import { buildDocx } from '../core/export/docx'
import { PRINT_PAGE_MARGINS, renderNoteHtml } from './print-html'
import type { ImportResult, NoteVersion, ProviderKind, PublicSettings, SimilarResponse } from '../shared/api'
import { SettingsStore } from './settings'
import { UsageStore } from './usage-store'
import { SiteAccountStore } from './site-auth'
import { LearningHistoryStore } from './learning-history'
import { createChatUsageEvent, createToolUsageEvent, isBudgetExceeded } from '../core/usage'
import { applySkillOverride } from '../core/ai/skill-catalog'

var MAX_ORIGINAL_BYTES = 20971520;
var MAX_IMAGE_BYTES = 52428800;
var MIME_BY_EXT = {
	".pdf": "application/pdf",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".doc": "application/msword",
	".txt": "text/plain",
	".md": "text/markdown",
	".html": "text/html",
	".htm": "text/html",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".svg": "image/svg+xml",
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".m4a": "audio/mp4",
	".ogg": "audio/ogg",
	".oga": "audio/ogg",
	".opus": "audio/opus",
	".flac": "audio/flac",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".mkv": "video/x-matroska"
};
var OCR_MIME_TYPES = /* @__PURE__ */ new Set([
	"application/pdf",
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/gif",
	"image/bmp",
	"image/tiff"
]);
function audioExtension(fileName) {
	return extname(fileName).toLowerCase();
}
function sha256(data) {
	return createHash("sha256").update(typeof data === "string" ? data : Buffer.from(data)).digest("hex");
}
function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
function clampText(text, max) {
	if (text.length <= max) return text;
	return `${text.slice(0, max - 1)}…`;
}
function diagramBlockText(block) {
	const d = block.data ?? {};
	if (Array.isArray(d.items) && d.items.length) return d.items.join("\n");
	if (Array.isArray(d.rows) && d.rows.length) return [d.header ?? [], ...d.rows].filter((row) => row.length).map((row) => row.join(" | ")).join("\n");
	if (typeof d.stem === "string" && d.stem.trim()) return [d.stem, ...(Array.isArray(d.options) ? d.options.map((option) => `- ${option}`) : [])].join("\n");
	for (const key of ["text", "caption", "alt", "latex", "title"]) if (typeof d[key] === "string" && d[key].trim()) return d[key].trim();
	return "";
}

function safeExtension(filePath, fallback = ".bin") {
	const ext = extname(filePath).toLowerCase();
	return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : fallback;
}
function mimeForPath(filePath) {
	return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}
function splitLongParagraphs(text, limit = 4e3) {
	const out = [];
	const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();
	if (!normalized) return out;
	const chunks = normalized.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
	for (const chunk of chunks) {
		if (chunk.length <= limit) {
			out.push(chunk);
			continue;
		}
		for (let i = 0; i < chunk.length; i += limit) out.push(chunk.slice(i, i + limit));
	}
	return out;
}
function subtitleImport(parsed, rawText) {
	const subtitles = parseSubtitles(rawText);
	if (!subtitles.text.trim()) return {
		...parsed,
		warnings: [...parsed.warnings, "字幕文件中没有可用文本，已保留原始文件"]
	};
	return {
		...parsed,
		kind: "text",
		title: parsed.title || "字幕",
		text: subtitles.text,
		warnings: [...parsed.warnings, `已解析 ${subtitles.format.toUpperCase()} 字幕，共 ${subtitles.cues.length} 条时间码`]
	};
}
function fallbackBlocks(parsed, sourceId) {
	const blocks = [];
	const pushPage = (text, page) => {
		for (const paragraph of splitLongParagraphs(text)) {
			if (blocks.length >= 400) return;
			const sourceRefs = [{
				sourceId,
				...page ? { page } : {}
			}];
			blocks.push({
				id: newBlockId(),
				type: "paragraph",
				version: 1,
				data: { text: paragraph },
				sourceRefs,
				origin: "source_excerpt",
				status: "accepted"
			});
		}
	};
	if (parsed.pages.length > 0) for (const page of parsed.pages) pushPage(page.text, page.page);
	else pushPage(parsed.text);
	return blocks;
}
function imageBlocks(parsed, assetPaths) {
	return assetPaths.slice(0, 30).map((assetPath, index) => ({
		id: newBlockId(),
		type: "image",
		version: 1,
		data: {
			assetPath,
			alt: parsed.images[index]?.fileName ? `来源图片：${parsed.images[index].fileName}` : "来源图片"
		},
		sourceRefs: [],
		origin: "source_excerpt",
		status: "accepted"
	}));
}
function toSimilarityNote(note) {
	return {
		id: note.id,
		title: note.title,
		summary: note.summary,
		subjects: note.metadata.subjects,
		knowledgePoints: note.metadata.knowledgePoints.map((point) => point.name),
		tags: note.metadata.tags,
		types: note.metadata.types,
		text: note.summary
	};
}
/**
* Owns the local library, the SQLite index and the import/AI orchestration.
* Every note is a self-contained .not package; SQLite is only a derived cache.
*/
export class LibraryService {
	libraryDir;
	indexDir;
	index;
	settings;
	historyRoot;
	notePaths = /* @__PURE__ */ new Map();
	siteAccounts;
	learningHistory;
	ready = null;
	constructor(settings) {
		this.settings = settings;
		this.libraryDir = settings.libraryDir;
		this.indexDir = join(settings.dataDir, "index");
		this.historyRoot = join(settings.dataDir, "history");
		mkdirSync(this.libraryDir, { recursive: true });
		mkdirSync(this.indexDir, { recursive: true });
		mkdirSync(this.historyRoot, { recursive: true });
		this.index = new SearchIndex(join(this.indexDir, "zhixia.db"));
		this.usage = new UsageStore(join(settings.dataDir, "usage.jsonl"));
		this.siteAccounts = new SiteAccountStore(settings.dataDir);
		this.learningHistory = new LearningHistoryStore(settings.dataDir);
	}
	exportDir() {
		const dir = join(this.settings.dataDir, "exports");
		mkdirSync(dir, { recursive: true });
		return dir;
	}
	async init() {
		if (this.ready) return this.ready;
		this.ready = this.doInit();
		return this.ready;
	}
	async doInit() {
		this.index.migrate();
		this.scanNotePaths();
		if (this.index.stats().notes === 0 && this.notePaths.size > 0) await this.rebuildIndex();
	}
	scanNotePaths() {
		this.notePaths.clear();
		for (const name of readdirSync(this.libraryDir)) {
			if (!name.toLowerCase().endsWith(".not")) continue;
			const noteId = name.slice(0, -4);
			this.notePaths.set(noteId, join(this.libraryDir, name));
		}
	}
	providerFor(providerKind, operation = "chat", noteId) {
		const current = this.settings.get();
		const kind = providerKind ?? current.provider;
		let base;
		if (kind === "mock") base = new MockProvider();
		else {
			const apiKey = this.settings.getApiKey();
			if (!apiKey) throw new Error("尚未配置 API Key。请在“设置”中填写 DeepSeek API Key，或切换到演示模式。");
			base = new DeepSeekProvider({
				apiKey,
				baseUrl: current.baseUrl,
				model: current.model,
				...(kind === "openai" ? { reasoningEffort: current.reasoningEffort, timeoutMs: 300_000 } : {})
			});
		}
		const provider = {
			id: base.id,
			label: base.label,
			model: base.model,
			capabilities: base.capabilities,
			chat: async (req) => {
				this.assertBudget(kind);
				const live = this.settings.get();
				const override = live.skillOverrides?.[operation] ?? "";
				const messages = override && req.messages[0]?.role === "system" ? [
					{
						...req.messages[0],
						content: applySkillOverride(req.messages[0].content, override)
					},
					...req.messages.slice(1)
				] : req.messages;
				const response = await base.chat({ ...req, messages });
				this.usage.record(createChatUsageEvent({
					provider: kind,
					model: response.model || base.model,
					usage: response.usage,
					operation,
					noteId
				}));
				return response;
			}
		};
		return {
			provider,
			kind
		};
	}
	usageReport() {
		return {
			summary: this.usage.summary(),
			events: this.usage.recent(30)
		};
	}
	clearUsage() {
		this.usage.clear();
	}
	listSiteAccounts() {
		return this.siteAccounts.list();
	}
	siteAccountStorage() {
		return this.siteAccounts.getStorageInfo();
	}
	upsertSiteAccount(input) {
		return this.siteAccounts.upsert(input);
	}
	deleteSiteAccount(id) {
		return this.siteAccounts.delete(id);
	}
	/**
	* Auth options for fetchWebPage from the best-matching site account.
	* Only main-process fetches receive cookie values; robots.txt never uses this.
	*/
	siteFetchOptions(url) {
		const auth = this.siteAccounts.getAuthForUrl(url);
		if (!auth) return void 0;
		const options = { cookie: auth.cookie };
		if (auth.userAgent) options.userAgent = auth.userAgent;
		if (auth.headers) options.headers = { ...auth.headers };
		return options;
	}
	assertBudget(kind) {
		const budget = this.settings.get().dailyBudgetUsd;
		if (kind === "mock" || budget <= 0) return;
		const today = this.usage.summary().todayCostUsd;
		if (isBudgetExceeded(today, budget)) throw new ProviderError("BUDGET_EXCEEDED", `今日 AI 预算已用完（估算 $${today.toFixed(4)} / 预算 $${budget.toFixed(2)}）。可在“设置 → 用量与预算”中调整预算或清除用量记录。`);
	}
	async search(options) {
		await this.init();
		return this.index.search(options);
	}
	async searchWithFilters(query, filters) {
		await this.init();
		return this.index.search({
			query,
			filters,
			limit: 100
		});
	}
	async smartSearch(options = {}) {
		await this.init();
		const limit = Math.min(100, Math.max(1, Number(options.limit) || 50));
		const query = String(options.query ?? "").trim().slice(0, 300);
		const local = await this.index.search({
			...options,
			query,
			limit
		});
		if (!query) return {
			...local,
			ai: false,
			expansions: []
		};
		try {
			const { provider } = this.providerFor(undefined, "search.expand");
			const expanded = await runSearchExpand(provider, query);
			const terms = [];
			const seen = new Set();
			for (const value of [...expanded.expansion.keywords, ...expanded.expansion.queries]) {
				const term = String(value ?? "").trim().slice(0, 40);
				const key = term.toLowerCase();
				if (!term || seen.has(key)) continue;
				seen.add(key);
				terms.push(term);
				if (terms.length >= 12) break;
			}
			if (terms.length === 0) return {
				...local,
				ai: false,
				expansions: [],
				warning: "AI 未返回扩展词，已回退本地检索。"
			};
			const batches = [];
			for (const term of terms) {
				batches.push(await this.index.search({
					...options,
					query: term,
					limit: Math.min(100, Math.max(20, limit * 2)),
					sort: "relevance"
				}));
			}
			const merged = mergeSearchResults(local, batches, limit);
			return {
				...merged,
				ai: true,
				expansions: terms
			};
		} catch (error) {
			return {
				...local,
				ai: false,
				expansions: [],
				warning: `AI 语义扩展不可用，已回退本地检索：${error?.message ?? error}`
			};
		}
	}
	/**
	* Notes + note-to-note relations for the knowledge map. The summary list
	* comes from the SQLite index (no 100-row search cap); relation records are
	* read from the authoritative .not packages, because the index intentionally
	* does not duplicate relation data.
	*/
	async graph() {
		await this.init();
		const notes = this.index.listAll();
		const noteIds = new Set(notes.map((note) => note.id));
		const relations = [];
		for (const note of notes) try {
			const { pkg } = await this.get(note.id);
			for (const relation of pkg.relations) if (noteIds.has(relation.from) && noteIds.has(relation.to)) relations.push(relation);
		} catch {}
		return {
			notes,
			relations
		};
	}
	/**
	* Inexpensive local recommendations: field-weighted TF-IDF over summaries
	* and metadata. No model call and no network; an empty library is valid.
	*/
	async similar(noteId, limit = 5) {
		await this.init();
		const notes = this.index.listAll();
		const targetSummary = notes.find((note) => note.id === noteId);
		if (!targetSummary) throw new Error("找不到要比较的笔记");
		const safeLimit = Math.max(1, Math.min(20, Math.trunc(limit) || 5));
		const target = toSimilarityNote(targetSummary);
		const candidates = notes.filter((note) => note.id !== noteId).map(toSimilarityNote);
		const toView = (match, note) => ({
			id: match.note.id,
			title: match.note.title,
			summary: note.summary,
			score: Math.round(match.score * 100) / 100,
			shared: match.shared,
			subjects: note.metadata.subjects,
			types: note.metadata.types,
			updatedAt: note.updatedAt
		});
		const byId = new Map(notes.map((note) => [note.id, note]));
		return {
			related: scoreSimilarNotes(target, candidates, {
				limit: safeLimit,
				minScore: .02
			}).map((match) => toView(match, byId.get(match.note.id))),
			mistakes: scoreSimilarNotes(target, candidates.filter((note) => note.types?.some((type) => type.toLowerCase() === "mistake")), {
				limit: safeLimit,
				minScore: .02
			}).map((match) => toView(match, byId.get(match.note.id)))
		};
	}
	/** P1: due/new queue plus seven-day outlook, built from the local index. */
	async reviewPlan(limit = 20) {
		await this.init();
		const dailyGoal = this.settings.getReviewSettings().dailyGoal;
		return buildReviewPlan(this.index.listAll(), {
			now: /* @__PURE__ */ new Date(),
			limit,
			dailyGoal
		});
	}
	/** P1: grade one note and persist its spaced-repetition state in the .not. */
	async reviewGrade(noteId, grade) {
		await this.init();
		const { pkg } = await this.get(noteId);
		const state = scheduleReview(pkg.manifest.metadata.review, grade, /* @__PURE__ */ new Date());
		const next = {
			...pkg,
			manifest: {
				...pkg.manifest,
				metadata: {
					...pkg.manifest.metadata,
					review: state
				}
			}
		};
		const result = await this.save(next);
		if (!result.ok) throw new Error(result.error ?? "保存复习状态失败");
		return {
			noteId,
			state
		};
	}
	async rebuildIndex() {
		try {
			this.index.clear();
			this.scanNotePaths();
			let count = 0;
			for (const [noteId, filePath] of this.notePaths) try {
				const { pkg } = await readNotPackage(filePath);
				this.index.indexNote(pkg, filePath);
				this.notePaths.set(pkg.manifest.noteId || noteId, filePath);
				count += 1;
			} catch {}
			return {
				ok: true,
				count
			};
		} catch (error) {
			return {
				ok: false,
				count: 0,
				error: error.message
			};
		}
	}
	async verify(noteId) {
		await this.init();
		const { pkg } = await this.get(noteId);
		const { provider } = this.providerFor(undefined, "note.verify", noteId);
		const result = await runVerifyNote(provider, {
			noteId,
			noteTitle: pkg.manifest.title,
			blocks: pkg.blocks
		});
		try {
			this.learningHistory.recordVerifyReport({
				noteId,
				noteTitle: pkg.manifest.title,
				result
			});
		} catch {}
		return result;
	}
	listQuizAttempts(query = {}) {
		return this.learningHistory.listQuizAttempts(query);
	}
	listVerifyReports() {
		return this.learningHistory.listVerifyReports();
	}
	latestVerifyReport(noteId) {
		return this.learningHistory.latestVerifyReport(noteId);
	}
	async generateQuiz(noteIds, count = 5, difficulty, options = {}) {
		await this.init();
		const requested = (Array.isArray(noteIds) ? noteIds : [noteIds]).map((id) => typeof id === "string" ? id.trim() : "").filter(Boolean);
		const unique = [...new Set(requested)];
		if (unique.length === 0) throw new Error("请至少选择一篇笔记再生成测验");
		const mode = normalizeQuizMode(options?.mode);
		const preset = normalizeQuizPreset(options?.preset);
		const sources = [];
		const titles = [];
		for (const noteId of unique) {
			const { pkg } = await this.get(noteId);
			titles.push(pkg.manifest.title);
			sources.push({
				noteId,
				noteTitle: pkg.manifest.title,
				blocks: pkg.blocks
			});
		}
		if (mode === "extract") {
			const result = extractQuizFromSources({
				sources,
				count,
				mode,
				preset,
				...difficulty !== void 0 ? { difficulty } : {}
			});
			return { quiz: result.quiz, warnings: result.warnings };
		}
		const runAi = async (aiMode, quizSources, extraWarnings = []) => {
			const { provider } = this.providerFor(undefined, "quiz.generate", unique[0]);
			const result = await runGenerateQuiz(provider, {
				sources: quizSources,
				count,
				mode: aiMode,
				preset,
				...difficulty !== void 0 ? { difficulty } : {}
			});
			result.quiz.noteId = unique[0];
			result.quiz.noteTitle = unique.length > 1 ? QUIZ_MULTI_SOURCE_TITLE : titles[0];
			result.quiz.mode = aiMode;
			result.quiz.preset = preset;
			return { quiz: result.quiz, warnings: [...extraWarnings, ...result.warnings] };
		};
		if (mode === "web") {
			const query = `${titles.slice(0, 2).join(" ")} 试题 答案 解析`.slice(0, 120);
			let results;
			try {
				results = await searchWeb(query, { limit: 5 });
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return runAi("ai", sources, [`联网检索失败（${message}），已回退为仅依据笔记出题。`]);
			}
			const webSources = results.map((result, index) => {
				const id = `web_${index + 1}`;
				return {
					noteId: id,
					noteTitle: result.title,
					url: result.url,
					blocks: [{
						id: `${id}_snippet`,
						type: "paragraph",
						data: { text: `${result.title}\n${result.snippet}` }
					}]
				};
			});
			return runAi("web", webSources, [`已联网检索 ${results.length} 条公开网页摘要（仅发送笔记标题作为检索词，未上传笔记正文）。`]);
		}
		return runAi("ai", sources);
	}
	/**
	* Re-run AI normalization over an existing note. The returned package is
	* only a candidate; the renderer must confirm and save it explicitly.
	*/
	async organizeNote(noteId) {
		await this.init();
		const { pkg } = await this.get(noteId);
		const { input, warnings } = collectReorganizeInput(pkg);
		const { provider } = this.providerFor(undefined, "ingest.normalize", noteId);
		const result = await runIngestNormalize(provider, input, { maxTokens: 32e3 });
		const built = buildReorganizedPackage(pkg, result.result, input);
		return {
			pkg: built.pkg,
			warnings: [
				...warnings,
				...result.warnings,
				...built.warnings
			],
			corrections: built.corrections
		};
	}
	async gradeQuiz(quiz, answers) {
		const grade = runGradeQuiz(quiz.questions, answers);
		try {
			const levels = (quiz.questions || []).map((question) => question && question.difficulty).filter((level) => typeof level === "number" && Number.isFinite(level));
			this.learningHistory.recordQuizAttempt({
				quizId: quiz.id,
				noteId: quiz.noteId,
				noteTitle: quiz.noteTitle,
				sourceNoteIds: Array.isArray(quiz.sources) ? quiz.sources.map((source) => source && source.noteId).filter(Boolean) : [quiz.noteId],
				mode: quiz.mode,
				preset: quiz.preset,
				difficulty: levels.length ? levels.reduce((sum, level) => sum + level, 0) / levels.length : undefined,
				grade
			});
		} catch {}
		return grade;
	}
	/**
	 * @param {string} noteId
	 * @param {string[]} [blockIds]
	 * @param {string} [instruction]
	 */
	async generateDiagram(noteId, blockIds = /** @type {string[]} */ ([]), instruction = "") {
		try {
			await this.init();
			const { pkg } = await this.get(noteId);
			if (pkg.manifest.metadata.locked) return { ok: false, error: "笔记已锁定，请先解锁后再画图。" };
			const wanted = Array.isArray(blockIds) ? new Set(blockIds.filter((id) => typeof id === "string")) : new Set();
			const selected = pkg.blocks.filter((block) => (wanted.size ? wanted.has(block.id) : true) && diagramBlockText(block).trim().length > 0);
			if (!selected.length) return { ok: false, error: "请选择至少一个有文字的笔记块再生成图。" };
			const { provider, kind } = this.providerFor(void 0, "diagram.generate", noteId);
			const result = await runGenerateDiagram(provider, {
				title: pkg.manifest.title,
				blocks: selected.map((block) => ({ id: block.id, type: block.type, text: diagramBlockText(block) })),
				instruction
			});
			const assetPath = `assets/svg/${newBlockId()}.svg`;
			const sourceRefs = [];
			const seen = new Set();
			for (const block of selected) for (const ref of block.sourceRefs ?? []) {
				const key = JSON.stringify(ref);
				if (seen.has(key)) continue;
				seen.add(key);
				sourceRefs.push(ref);
			}
			const block = {
				id: newBlockId(),
				type: "image",
				version: 1,
				data: {
					svgPath: assetPath,
					alt: result.alt || result.title,
					caption: result.caption || result.title
				},
				sourceRefs,
				origin: "image_redraw",
				status: "needs_review"
			};
			const blocks = [...pkg.blocks];
			let insertAt = blocks.length;
			if (wanted.size) for (let index = blocks.length - 1; index >= 0; index--) if (wanted.has(blocks[index].id)) {
				insertAt = index + 1;
				break;
			}
			blocks.splice(insertAt, 0, block);
			const saved = await this.save({
				...pkg,
				blocks,
				assets: { ...pkg.assets, [assetPath]: new TextEncoder().encode(result.svg) }
			});
			if (!saved.ok) return { ok: false, error: saved.error };
			return {
				ok: true,
				pkg: saved.pkg,
				blockId: block.id,
				title: result.title,
				alt: result.alt,
				caption: result.caption,
				warnings: [...result.warnings, `已生成 SVG 并暂存为该笔记新版本（${kind}）`]
			};
		} catch (error) {
			return { ok: false, error: error?.message ?? String(error) };
		}
	}
	async gradeSubjective(quiz, answers) {
		await this.init();
		const { provider } = this.providerFor(undefined, "quiz.grade", quiz.noteId);
		return gradeSubjectiveQuiz(provider, quiz, answers);
	}
	async saveMistakeNote(quiz, answers) {
		await this.init();
		const grade = runGradeQuiz(quiz.questions, answers);
		const sourceIds = [...new Set([
			...(Array.isArray(quiz.sources) ? quiz.sources.map((source) => source.noteId) : []),
			...(quiz.noteId ? [quiz.noteId] : []),
			...quiz.questions.flatMap((question) => Array.isArray(question.sourceNoteIds) ? question.sourceNoteIds : [])
		].filter(Boolean))];
		const sourcePackages = [];
		for (const sourceId of sourceIds) {
			try {
				const { pkg } = await this.get(sourceId);
				sourcePackages.push(pkg);
			} catch {
				// The original note may have been deleted; keep the mistake note
				// even when one source is no longer available.
			}
		}
		const refsByBlockId = {};
		const sourcesById = new Map();
		const snapshots = {};
		for (const pkg of sourcePackages) {
			for (const block of pkg.blocks) refsByBlockId[block.id] = Array.isArray(block.sourceRefs) ? block.sourceRefs : [];
			for (const source of pkg.sources ?? []) {
				if (!sourcesById.has(source.id)) {
					sourcesById.set(source.id, {
						...source,
						originalIncluded: false
					});
				}
				if (source.snapshot && pkg.snapshots?.[source.snapshot] && snapshots[source.snapshot] === void 0) snapshots[source.snapshot] = pkg.snapshots[source.snapshot];
			}
		}
		const built = buildMistakeBlocks({
			quiz,
			grade,
			sourceRefsByBlockId: refsByBlockId
		});
		if (built.blocks.length === 0) return {
			ok: false,
			error: "本次测验没有错题或待复盘题。"
		};
		const subjects = [...new Set(sourcePackages.flatMap((pkg) => pkg.manifest.metadata?.subjects ?? []).filter(Boolean))];
		const knowledgePoints = [];
		const seenKnowledge = new Set();
		for (const pkg of sourcePackages) {
			for (const point of pkg.manifest.metadata?.knowledgePoints ?? []) {
				if (seenKnowledge.has(point.id)) continue;
				seenKnowledge.add(point.id);
				knowledgePoints.push(point);
			}
		}
		const scopeTitle = quiz.noteTitle || "本次测验";
		const title = `错题复盘 · ${scopeTitle}`;
		const manifest = createNoteManifest(newNoteId(), title, {
			...emptyMetadata(),
			subjects,
			...(subjects[0] ? { primarySubject: subjects[0] } : {}),
			knowledgePoints,
			importance: 4,
			difficulty: 3,
			types: ["mistake"],
			status: "needs_review",
			tags: ["错题复盘"]
		}, nowIso());
		manifest.summary = `来自《${scopeTitle}》的一次测验：自动判分错 ${built.wrongCount} 题，需人工核对 ${built.manualCount} 题。`;
		const pkg = {
			manifest,
			blocks: built.blocks,
			sources: [...sourcesById.values()],
			relations: [],
			assets: {},
			snapshots
		};
		const saved = await this.save(pkg);
		if (!saved.ok) return {
			ok: false,
			error: saved.error
		};
		return {
			ok: true,
			noteId: saved.pkg.manifest.noteId,
			title: saved.pkg.manifest.title,
			wrongCount: built.wrongCount,
			manualCount: built.manualCount
		};
	}
	async get(noteId) {
		await this.init();
		const filePath = this.notePaths.get(noteId) ?? join(this.libraryDir, `${noteId}.not`);
		if (!existsSync(filePath)) throw new Error("笔记文件不存在，可能已被移动或删除");
		const result = await readNotPackage(filePath);
		return {
			pkg: result.pkg,
			warnings: result.warnings
		};
	}
	async save(pkg) {
		await this.init();
		try {
			const filePath = join(this.libraryDir, `${pkg.manifest.noteId}.not`);
			let previousRevision = 0;
			let previousPkg = null;
			if (existsSync(filePath)) try {
				const previous = await readNotPackage(filePath);
				previousRevision = previous.pkg.manifest.revision;
				previousPkg = previous.pkg;
			} catch {
				previousRevision = 0;
			}
			if (previousPkg?.manifest.metadata.locked && pkg.manifest.metadata.locked !== false) return {
				ok: false,
				error: "笔记已锁定。请先解锁后再修改。"
			};
			if (previousPkg) this.archiveVersion(pkg.manifest.noteId, filePath, previousRevision);
			const revision = Math.max(pkg.manifest.revision || 1, previousRevision + 1);
			const manifest = {
				...pkg.manifest,
				revision,
				updatedAt: nowIso(),
				title: clampText(pkg.manifest.title.trim() || "未命名笔记", 500),
				summary: pkg.manifest.summary ? clampText(pkg.manifest.summary, 5e3) : ""
			};
			const next = {
				...pkg,
				manifest
			};
			await writeNotPackage(filePath, next);
			this.notePaths.set(manifest.noteId, filePath);
			this.index.indexNote(next, filePath);
			this.pruneVersions(pkg.manifest.noteId);
			return {
				ok: true,
				pkg: next
			};
		} catch (error) {
			return {
				ok: false,
				error: error.message
			};
		}
	}
	async versions(noteId) {
		try {
			await this.init();
			const filePath = this.notePaths.get(noteId) ?? join(this.libraryDir, `${noteId}.not`);
			if (!existsSync(filePath)) return {
				ok: false,
				error: "笔记文件不存在，可能已被移动或删除"
			};
			const current = await readNotPackage(filePath);
			const versions = /* @__PURE__ */ new Map();
			versions.set(current.pkg.manifest.revision, {
				revision: current.pkg.manifest.revision,
				title: current.pkg.manifest.title,
				updatedAt: current.pkg.manifest.updatedAt,
				current: true
			});
			const dir = join(this.historyRoot, noteId);
			if (existsSync(dir)) for (const name of readdirSync(dir)) {
				if (!name.endsWith(".not")) continue;
				try {
					const archived = await readNotPackage(join(dir, name));
					const revision = archived.pkg.manifest.revision;
					if (!versions.has(revision)) versions.set(revision, {
						revision,
						title: archived.pkg.manifest.title,
						updatedAt: archived.pkg.manifest.updatedAt,
						current: false
					});
				} catch {}
			}
			return {
				ok: true,
				versions: [...versions.values()].sort((a, b) => b.revision - a.revision)
			};
		} catch (error) {
			return {
				ok: false,
				error: error.message
			};
		}
	}
	async restoreVersion(noteId, revision) {
		try {
			await this.init();
			const current = await this.get(noteId);
			if (current.pkg.manifest.metadata.locked) return {
				ok: false,
				error: "笔记已锁定。请先解锁后再恢复历史版本。"
			};
			if (current.pkg.manifest.revision === revision) return {
				ok: true,
				pkg: current.pkg
			};
			const filePath = join(this.historyRoot, noteId, `${revision}.not`);
			if (!existsSync(filePath)) return {
				ok: false,
				error: "历史版本不存在"
			};
			const archived = await readNotPackage(filePath);
			if (archived.pkg.manifest.noteId !== noteId) return {
				ok: false,
				error: "历史版本与当前笔记不匹配"
			};
			return await this.save(archived.pkg);
		} catch (error) {
			return {
				ok: false,
				error: error.message
			};
		}
	}
	archiveVersion(noteId, sourcePath, revision) {
		try {
			if (!revision) return;
			const dir = join(this.historyRoot, noteId);
			mkdirSync(dir, { recursive: true });
			const target = join(dir, `${revision}.not`);
			if (!existsSync(target)) copyFileSync(sourcePath, target);
		} catch {}
	}
	pruneVersions(noteId, keep = 20) {
		try {
			const dir = join(this.historyRoot, noteId);
			if (!existsSync(dir)) return;
			const files = readdirSync(dir).filter((name) => /^\d+\.not$/.test(name)).sort((a, b) => Number.parseInt(b, 10) - Number.parseInt(a, 10));
			for (const name of files.slice(keep)) unlinkSync(join(dir, name));
		} catch {}
	}
	async delete(noteId) {
		await this.init();
		const filePath = this.notePaths.get(noteId) ?? join(this.libraryDir, `${noteId}.not`);
		try {
			if (existsSync(filePath)) unlinkSync(filePath);
			this.index.removeNote(noteId);
			this.notePaths.delete(noteId);
			return { ok: true };
		} catch (error) {
			return {
				ok: false,
				error: error.message
			};
		}
	}
	async importPaths(paths, importOptions = {}) {
		await this.init();
		const results = [];
		const items = [];
		const indexByPath = /* @__PURE__ */ new Map();
		const provider = this.settings.get().provider;
		for (const [index, path] of paths.entries()) {
			if (path.toLowerCase().endsWith(".not")) {
				results[index] = await this.importFile(path, importOptions);
				continue;
			}
			try {
				const bytes = readFileSync(path);
				items.push({
					path,
					sourceHash: fingerprintBytes(bytes)
				});
				indexByPath.set(path, index);
			} catch {
				results[index] = await this.importFile(path, importOptions);
			}
		}
		const plan = planImportBatch(items, {
			existing: this.index.findNoteIdsBySourceHashes(items.map((item) => item.sourceHash)),
			limit: 200
		});
		const skippedResult = (error, extra = {}) => ({
			ok: false,
			skipped: true,
			error,
			warnings: [],
			usedAi: false,
			provider,
			...extra
		});
		await Promise.all(plan.accepted.map(async (item) => {
			const index = indexByPath.get(item.path ?? "");
			if (index === void 0) return;
			results[index] = await this.importFile(item.path, importOptions);
		}));
		for (const duplicate of plan.duplicates) {
			const index = indexByPath.get(duplicate.item.path ?? "");
			if (index === void 0) continue;
			results[index] = skippedResult(duplicate.reason === "existing" ? "资料库已有相同内容的笔记，已跳过重复导入" : `与本批次中的另一份资料内容相同（${duplicate.duplicateOf}），已跳过`, {
				...duplicate.existingNoteId ? { duplicateNoteId: duplicate.existingNoteId } : {},
				warnings: duplicate.reason === "existing" ? ["可打开已有笔记继续阅读"] : ["同一批次只导入第一份相同内容"]
			});
		}
		for (const skipped of plan.skipped) {
			const index = indexByPath.get(skipped.item.path ?? "");
			if (index === void 0) continue;
			results[index] = skippedResult(skipped.reason === "limit" ? "单次批量导入上限为 200 份，已跳过超出部分" : "无法识别这份资料");
		}
		return results;
	}
	/**
	* Optional DeepSeek OCR / ASR enrichment. A tool failure never fails the
	* import: the source bytes remain the authoritative copy and the reason is
	* surfaced as a warning.
	*/
	async applyMediaEnrichment(parsed, original, fileName, warnings, importOptions = {}) {
		if (!original || original.byteLength === 0) return parsed;
		const current = this.settings.get();
		const apiKey = this.settings.getApiKey();
		let canUseDeepSeek = current.provider === "deepseek" && Boolean(apiKey);
		if (canUseDeepSeek) try {
			this.assertBudget("deepseek");
		} catch (error) {
			canUseDeepSeek = false;
			warnings.push(error.message);
		}
		const ocrEngine = importOptions.ocrEngine === "local" || importOptions.ocrEngine === "deepseek" || importOptions.ocrEngine === "auto"
			? importOptions.ocrEngine
			: "auto";
		const ocrPages = typeof importOptions.ocrPages === "string" ? importOptions.ocrPages.trim() : "";
		const ocrCanUseDeepSeek = canUseDeepSeek && ocrEngine !== "local";
		let next = parsed;
		if (parsed.kind === "pdf" && (ocrPages || parsed.needsOcr || (parsed.ocrPageNumbers || []).length > 0)) {
			next = await this.applyPdfOcr(next, original, fileName, current, apiKey, ocrEngine, ocrCanUseDeepSeek, warnings, ocrPages);
		}
		// Text-layer extraction sometimes returns broken math (subset fonts/Type3
		// glyphs). Detect those pages even when the PDF has a usable text layer and
		// rescue only the flagged pages by rendering + OCR.
		if (next.kind === "pdf") {
			const mathResult = await rescuePdfMathPages(next, new Uint8Array(original), {
				pageRange: ocrPages || undefined,
				scale: 2.4,
				providerOcr: ocrCanUseDeepSeek && apiKey ? async (image) => {
					this.assertBudget("deepseek");
					const result = await recognizeFile({
						apiKey,
						baseUrl: current.baseUrl,
						data: image.data,
						fileName: `page-${image.page}.png`,
						mimeType: "image/png",
						purpose: "text_recognition"
					});
					this.usage.record(createToolUsageEvent({
						kind: "ocr",
						provider: "deepseek",
						operation: "ocr.pdf.math",
						units: result.pageCount
					}));
					return result.pages.map((page) => page.text).join("\n\n").trim();
				} : undefined
			});
			if (mathResult.warnings.length) warnings.push(...mathResult.warnings);
			next = mathResult.parsed;
		}
		if (Boolean(parsed.needsOcr) && parsed.kind === "image") {
			let ocrDone = false;
			let deepseekError = "";
			if (ocrEngine === "deepseek" && !canUseDeepSeek) warnings.push("已选择 DeepSeek OCR，但当前没有可用密钥，已尝试本地 OCR");
			if (ocrCanUseDeepSeek && OCR_MIME_TYPES.has(parsed.mimeType)) try {
				const result = await recognizeFile({
					apiKey,
					baseUrl: current.baseUrl,
					data: original,
					fileName,
					mimeType: parsed.mimeType
				});
				this.usage.record(createToolUsageEvent({
					kind: "ocr",
					provider: "deepseek",
					operation: "ocr",
					units: result.pageCount
				}));
				next = applyOcrPages(next, result);
				ocrDone = Boolean(next.text.trim());
				if (!ocrDone) warnings.push("DeepSeek OCR 没有返回可用文本，已保留原始文件");
			} catch (error) {
				deepseekError = error.message;
				warnings.push(`DeepSeek OCR 未完成，已尝试本地 OCR：${deepseekError}`);
			}
			else if (ocrCanUseDeepSeek) warnings.push("该图片格式暂不支持 DeepSeek OCR，已尝试本地 OCR");
			if (!ocrDone && parsed.kind === "image") try {
				const local = await detectLocalOcr();
				if (!local.available) warnings.push(local.reason || "本机未启用本地 OCR，已保留原文件");
				else if (!local.chineseAvailable) warnings.push("本机未安装中文 OCR 语言包，已保留原文件");
				else {
					const localText = (await recognizeImageLocal(original, {
						fileName,
						language: local.chineseLanguage,
						tempDir: join(dirname(this.libraryDir), "ocr-temp")
					})).text.trim();
					if (localText) {
						next = applyOcrPages(next, {
							id: "local_ocr",
							purpose: "text_recognition",
							pageCount: 1,
							pages: [{
								index: 0,
								text: localText
							}]
						}, "本地 OCR");
						ocrDone = true;
					} else warnings.push("本地 OCR 没有返回可用文本，已保留原始文件");
				}
			} catch (error) {
				warnings.push(`本地 OCR 未完成，已保留原始内容：${error.message}`);
			}
			if (!ocrDone) {
				if (!ocrCanUseDeepSeek) warnings.push("未使用 DeepSeek OCR：请切换到 DeepSeek 并配置 API Key 后重新导入");
				else if (parsed.kind === "pdf" && !deepseekError) warnings.push("PDF OCR 未完成，已保留原始内容");
			}
		}
		if (parsed.kind === "audio") {
			const extension = audioExtension(fileName);
			if (![
				".wav",
				".ogg",
				".oga",
				".opus"
			].includes(extension)) warnings.push("仅 16-bit PCM WAV 或 Ogg Opus 音频可调用 DeepSeek ASR，已保留原文件");
			else if (!canUseDeepSeek) warnings.push("未使用 DeepSeek ASR：请切换到 DeepSeek 并配置 API Key 后重新导入");
			else try {
				const result = await transcribeFile({
					apiKey,
					baseUrl: current.baseUrl,
					data: original,
					fileName,
					mimeType: parsed.mimeType
				});
				this.usage.record(createToolUsageEvent({
					kind: "asr",
					provider: "deepseek",
					operation: "asr",
					units: result.durationMs
				}));
				next = applyAsrTranscript(next, result);
				if (!next.text.trim()) warnings.push("DeepSeek ASR 没有返回可用转写，已保留原始音频");
			} catch (error) {
				warnings.push(`语音转写未完成，已保留原始音频：${error.message}`);
			}
		}
		if (next.kind === "docx" && next.images.length > 0) next = await this.applyDocxImageOcr(next, ocrCanUseDeepSeek, apiKey, current.baseUrl, warnings);
		return next;
	}
	/**
	* Renders and OCRs selected PDF pages (or the pages a mixed PDF marked as
	* image-only). This is deliberately page-limited: text pages stay intact,
	* and a long PDF is not silently OCR'd in full.
	*/
	async applyPdfOcr(parsed, original, fileName, current, apiKey, ocrEngine, canUseDeepSeek, warnings, ocrPages) {
		const pageCount = parsed.pageCount ?? parsed.pages.length;
		if (!pageCount) return parsed;
		let targets;
		if (ocrPages) targets = parsePageSelection(ocrPages, pageCount);
		else if (Array.isArray(parsed.ocrPageNumbers) && parsed.ocrPageNumbers.length) targets = parsePageSelection(parsed.ocrPageNumbers.join(","), pageCount);
		else targets = Array.from({ length: Math.min(pageCount, 40) }, (_, index) => index + 1);
		if (!targets || targets.length === 0) {
			warnings.push("PDF OCR 未选择有效页码，已保留原文");
			return parsed;
		}
		if (targets.length >= 40 && pageCount > 40) warnings.push("PDF 页数超过 40，本次 OCR 最多处理 40 页；可用 OCR 页码缩小范围");
		let images;
		try {
			images = await renderPdfPagesToPng(new Uint8Array(original), targets);
		} catch (error) {
			throw new Error(`PDF 页渲染失败：${error.message}`);
		}
		const ocrPagesResult = [];
		let ocrDone = false;
		let deepseekError = "";
		if (ocrEngine === "deepseek" && !canUseDeepSeek) warnings.push("已选择 DeepSeek OCR，但当前没有可用密钥，已尝试本地 OCR");
		if (canUseDeepSeek) try {
			this.assertBudget("deepseek");
			for (const image of images) {
				const result = await recognizeFile({
					apiKey,
					baseUrl: current.baseUrl,
					data: image.data,
					fileName: `page-${image.page}.png`,
					mimeType: "image/png",
					purpose: "text_recognition"
				});
				this.usage.record(createToolUsageEvent({
					kind: "ocr",
					provider: "deepseek",
					operation: "ocr.pdf.pages",
					units: result.pageCount
				}));
				for (const page of result.pages) ocrPagesResult.push({
					index: image.page - 1,
					text: page.text
				});
			}
			ocrDone = ocrPagesResult.some((page) => page.text.trim().length > 0);
			if (!ocrDone) warnings.push("DeepSeek OCR 没有返回可用文本，已保留原始内容");
		} catch (error) {
			deepseekError = error.message;
			warnings.push(`DeepSeek PDF OCR 未完成，已尝试本地 OCR：${deepseekError}`);
		}
		if (!ocrDone) {
			const local = await detectLocalOcr();
			if (!local.available) warnings.push(local.reason || "本机未启用本地 OCR，已保留原始内容");
			else if (!local.chineseAvailable) warnings.push("本机未安装中文 OCR 语言包，已保留原始内容");
			else {
				let localCount = 0;
				for (const image of images) {
					try {
						const text = (await recognizeImageLocal(image.data, {
							fileName: `page-${image.page}.png`,
							language: local.chineseLanguage,
							tempDir: join(dirname(this.libraryDir), "ocr-temp")
						})).text.trim();
						if (text) {
							ocrPagesResult.push({ index: image.page - 1, text });
							localCount += 1;
						}
					} catch (error) {
						warnings.push(`第 ${image.page} 页本地 OCR 未完成：${error.message}`);
					}
				}
				ocrDone = localCount > 0;
				if (ocrDone) warnings.push(`已通过本地 OCR 识别 ${localCount} 页`);
				else warnings.push("本地 OCR 没有返回可用文本，已保留原始内容");
			}
		}
		if (!ocrDone) return parsed;
		const result = {
			id: "pdf_page_ocr",
			purpose: "text_recognition",
			pageCount,
			pages: ocrPagesResult
		};
		const targetSet = new Set(targets);
		const base = {
			...parsed,
			pages: parsed.pages.map((page) => targetSet.has(page.page) ? { ...page, text: "" } : page),
			ocrPageNumbers: targets
		};
		const merged = applyOcrPages(base, result, canUseDeepSeek && ocrPagesResult.length ? "DeepSeek OCR" : "本地 OCR");
		const remaining = (parsed.ocrPageNumbers || []).filter((page) => !targetSet.has(page));
		return {
			...merged,
			needsOcr: remaining.length > 0,
			...(remaining.length > 0 ? { ocrPageNumbers: remaining } : {})
		};
	}
	/**
	* OCRs embedded DOCX media (text pages pasted as pictures, scanned forms).
	* DeepSeek is tried first when configured; local Windows OCR is the offline
	* fallback. Text is appended to the parsed snapshot in image order so it is
	* visible to search and AI organization. Any failure keeps the original image.
	*/
	async applyDocxImageOcr(parsed, canUseDeepSeek, apiKey, baseUrl, warnings) {
		if (!parsed.images.length) return parsed;
		const limit = 30;
		const images = parsed.images.slice(0, limit);
		if (parsed.images.length > limit) warnings.push(`DOCX 内嵌图片超过 ${limit} 张，仅 OCR 前 ${limit} 张`);
		const sections = [];
		let local;
		let localChecked = false;
		let deepseekCount = 0;
		let localCount = 0;
		let skippedCount = 0;
		let deepseekAllowed = canUseDeepSeek;
		for (const [index, image] of images.entries()) {
			if (!OCR_MIME_TYPES.has(image.mimeType)) {
				skippedCount += 1;
				warnings.push(`跳过 DOCX 图片 ${image.fileName}：格式 ${image.mimeType} 不支持 OCR`);
				continue;
			}
			let text = "";
			if (deepseekAllowed) try {
				this.assertBudget("deepseek");
				const result = await recognizeFile({
					apiKey,
					baseUrl,
					data: image.data,
					fileName: image.fileName,
					mimeType: image.mimeType,
					purpose: "text_recognition"
				});
				this.usage.record(createToolUsageEvent({
					kind: "ocr",
					provider: "deepseek",
					operation: "ocr.docx",
					units: result.pageCount
				}));
				text = cleanText(result.pages.map((page) => stripOcrMarkup(page.text)).join("\n")).trim();
				if (text) deepseekCount += 1;
			} catch (error) {
				if (error?.code === "BUDGET_EXCEEDED") deepseekAllowed = false;
				warnings.push(`DOCX 图片 ${image.fileName} 的 DeepSeek OCR 未完成，已尝试本地 OCR：${error.message}`);
			}
			if (!text) {
				if (!localChecked) {
					local = await detectLocalOcr();
					localChecked = true;
				}
				if (local?.available && local.chineseAvailable) try {
					text = (await recognizeImageLocal(image.data, {
						fileName: image.fileName,
						language: local.chineseLanguage,
						tempDir: join(dirname(this.libraryDir), "ocr-temp")
					})).text.trim();
					if (text) localCount += 1;
				} catch (error) {
					warnings.push(`DOCX 图片 ${image.fileName} 的本地 OCR 未完成：${error.message}`);
				}
			}
			if (text) sections.push(`【Word 内嵌图片 ${index + 1}：${image.fileName}】\n${text}`);
			else if (!warnings.some((warning) => warning.includes(image.fileName))) warnings.push(`DOCX 图片 ${image.fileName} 未识别出可用文字，已保留原图`);
		}
		if (!sections.length) return parsed;
		const text = cleanText([parsed.text, ...sections].filter(Boolean).join("\n\n"));
		const stale = /* @__PURE__ */ new Set(["DOCX 中未提取到文本，文档可能由图片构成，需要 OCR 处理", "DOCX 中未提取到文本"]);
		return {
			...parsed,
			text,
			pages: [{ text }],
			needsOcr: false,
			warnings: [...parsed.warnings.filter((warning) => !stale.has(warning)), `已 OCR DOCX 内嵌图片 ${deepseekCount + localCount} 张${deepseekCount ? `（DeepSeek ${deepseekCount}）` : ""}${localCount ? `（本地 OCR ${localCount}）` : ""}${skippedCount ? `，跳过 ${skippedCount} 张` : ""}`]
		};
	}
	async importFile(filePath, importOptions = {}) {
		try {
			if (filePath.toLowerCase().endsWith(".not")) return await this.importNotFile(filePath);
			const data = readFileSync(filePath);
			const fileName = basename(filePath);
			const kind = detectImportKind(fileName, data);
			let parsed;
			if (kind === "pdf") parsed = await parsePdf(data, { fileName });
			else if (kind === "docx") parsed = await parseDocx(data, { fileName });
			else if (kind === "image") parsed = parseImage(data, { fileName });
			else if (kind === "html") parsed = await parseHtml(new TextDecoder("utf-8").decode(data), void 0);
			else if (kind === "text") {
				parsed = parseText(data, { fileName });
				if (/\.(srt|vtt)$/i.test(fileName)) parsed = subtitleImport(parsed, parsed.text);
			} else if (kind === "audio" || kind === "video") parsed = placeholderImport(kind, fileName);
			else throw new ImportError("UNSUPPORTED_TYPE", `暂不支持导入 ${fileName}；P0 支持 PDF、DOCX、文本、HTML 与图片/音频/视频原件`);
			const sourceKind = kind === "image" ? "image" : kind === "audio" ? "audio" : kind === "video" ? "video" : "file";
			return await this.createNoteFromParsed(parsed, {
				original: data,
				originalName: fileName,
				sourceKind,
				importOptions
			});
		} catch (error) {
			return this.errorResult(error);
		}
	}
	async importNotFile(filePath) {
		await this.init();
		const { pkg, warnings } = await readNotPackage(filePath);
		let noteId = pkg.manifest.noteId;
		let title = pkg.manifest.title;
		const target = join(this.libraryDir, `${noteId}.not`);
		let nextPackage = pkg;
		if (this.notePaths.has(noteId) || existsSync(target)) {
			noteId = newNoteId();
			title = `${title}（导入副本）`;
			nextPackage = forkNotPackage(pkg, {
				noteId,
				title
			});
		}
		const nextPath = join(this.libraryDir, `${noteId}.not`);
		await writeNotPackage(nextPath, nextPackage);
		this.notePaths.set(noteId, nextPath);
		this.index.indexNote(nextPackage, nextPath);
		return {
			ok: true,
			noteId,
			title,
			warnings: [...warnings, "从 .not 包导入，内容与来源保持不变"],
			usedAi: false,
			provider: this.settings.get().provider
		};
	}
	async importUrl(url, importOptions = {}) {
		try {
			if (isVideoPageUrl(url)) {
				const parsed = await fetchVideoUrl(url);
				return await this.createNoteFromParsed(parsed, {
					sourceUri: parsed.finalUrl || url,
					sourceKind: "video",
					original: void 0,
					importOptions
				});
			}
			let parsed = await fetchWebPage(url, this.siteFetchOptions(url));
			if (isSubtitleUrl(url)) parsed = subtitleImport(parsed, parsed.text);
			else if (parsed.kind === "html" && parsed.rawHtml) {
				const tracks = extractSubtitleTracks(parsed.rawHtml, parsed.finalUrl || url);
				for (const track of tracks.slice(0, 2)) try {
					const subtitlePage = await fetchWebPage(track.url, this.siteFetchOptions(track.url));
					const withTrack = subtitleImport(parsed, subtitlePage.text);
					withTrack.warnings.push(`从页面字幕轨道提取：${track.label || track.lang || "未命名字幕"}`);
					withTrack.title = `${parsed.title}（字幕）`;
					return await this.createNoteFromParsed(withTrack, {
						sourceUri: track.url,
						sourceKind: "url",
						original: void 0,
						importOptions
					});
				} catch {}
			}
			return await this.createNoteFromParsed(parsed, {
				sourceUri: url,
				sourceKind: "url",
				original: void 0,
				importOptions
			});
		} catch (error) {
			return this.errorResult(error);
		}
	}
	async importSite(url, options = {}) {
		try {
			if (isVideoPageUrl(url)) return [await this.importUrl(url, options)];
			const parsed = await fetchWebPage(url, this.siteFetchOptions(url));
			if (parsed.kind !== "html" || !parsed.rawHtml) return [await this.createNoteFromParsed(parsed, {
				sourceUri: url,
				sourceKind: "url",
				original: void 0,
				importOptions: options
			})];
			const startUrl = parsed.finalUrl || url;
			const maxPages = Math.max(1, Math.min(30, Math.floor(options.maxPages ?? 10)));
			const maxDepth = Math.max(0, Math.min(2, Math.floor(options.maxDepth ?? 1)));
			const robots = await this.loadRobotsRules(startUrl);
			const planOptions = {
				sameOrigin: true,
				maxPages,
				maxDepth,
				...robots ? { robots } : {}
			};
			const state = createSitePlanState();
			const queue = planSitePages(startUrl, parsed.rawHtml, planOptions, state);
			const results = [];
			const visited = /* @__PURE__ */ new Set();
			const startPage = queue.find((page) => page.depth === 0);
			if (startPage) {
				visited.add(startPage.url);
				results.push(await this.createNoteFromParsed(parsed, {
					sourceUri: startPage.url,
					sourceKind: "url",
					original: void 0,
					importOptions: options
				}));
			}
			const remaining = queue.filter((page) => !visited.has(page.url));
			for (const [index, page] of remaining.entries()) {
				if (results.length >= maxPages) break;
				if (visited.has(page.url)) continue;
				visited.add(page.url);
				if (index > 0) await delay(150);
				try {
					const child = await fetchWebPage(page.url, this.siteFetchOptions(page.url));
					results.push(await this.createNoteFromParsed(child, {
						sourceUri: child.finalUrl || page.url,
						sourceKind: "url",
						original: void 0,
						importOptions: options
					}));
					if (child.kind === "html" && child.rawHtml) {
						for (const next of planSitePages(page.url, child.rawHtml, planOptions, state)) if (!visited.has(next.url)) remaining.push(next);
					}
				} catch (error) {
					results.push(this.errorResult(error));
				}
			}
			return results;
		} catch (error) {
			return [this.errorResult(error)];
		}
	}
	async loadRobotsRules(url) {
		try {
			const parsed = await fetchWebPage(new URL("/robots.txt", url).toString());
			if (!parsed.text.trim()) return void 0;
			return parseRobotsTxt(parsed.text, "zhixia");
		} catch {
			return;
		}
	}
	errorResult(error) {
		const message = error instanceof Error ? error.message : String(error);
		let hint = "";
		if (error instanceof ImportError && !message.includes("设置 → 站点账号")) {
			if (error.code === "AUTH_REQUIRED") hint = "请打开“设置 → 站点账号”，为该站点添加登录 Cookie 后重试。";
			else if (error.code === "AUTH_EXPIRED") hint = "请打开“设置 → 站点账号”，更新该站点的 Cookie 后重试。";
		}
		return {
			ok: false,
			error: hint ? `${message} ${hint}` : message,
			warnings: [],
			usedAi: false,
			provider: this.settings.get().provider
		};
	}
	async createNoteFromParsed(parsed, options) {
		const sourceId = newSourceId();
		const now = nowIso();
		const originalName = options.originalName || parsed.title || "未命名笔记";
		const importOptions = options.importOptions || {};
		const mediaWarnings = [];
		parsed = await this.applyMediaEnrichment(parsed, options.original, originalName, mediaWarnings, importOptions);
		const warnings = [...parsed.warnings, ...mediaWarnings];
		const fingerprintSource = parsed.text.trim() ? parsed.text : options.original;
		if (fingerprintSource) {
			const duplicateIds = this.index.findNoteIdsBySourceHash(sha256(fingerprintSource));
			if (duplicateIds.length > 0) return {
				ok: false,
				skipped: true,
				duplicateNoteId: duplicateIds[0],
				error: "资料库已有相同内容的笔记，已跳过重复导入",
				warnings,
				usedAi: false,
				provider: this.settings.get().provider
			};
		}
		const title = clampText((parsed.title || options.originalName || "未命名笔记").trim(), 500);
		const assets = {};
		const snapshots = {};
		const originalExt = safeExtension(originalName, ".bin");
		let originalAssetPath;
		if (options.original && options.original.byteLength > 0) {
			const limit = options.sourceKind === "image" ? MAX_IMAGE_BYTES : MAX_ORIGINAL_BYTES;
			if (options.original.byteLength <= limit) {
				originalAssetPath = `assets/originals/${sourceId}${originalExt}`;
				assets[originalAssetPath] = options.original;
			} else warnings.push("原始文件超过包内保留阈值，仅保解析快照和哈希");
		}
		const parsedImagePaths = [];
		for (let i = 0; i < parsed.images.length; i += 1) {
			const image = parsed.images[i];
			const ext = safeExtension(image.fileName, image.mimeType === "image/png" ? ".png" : ".jpg");
			const assetPath = `assets/originals/${sourceId}_img${i + 1}${ext}`;
			assets[assetPath] = image.data;
			parsedImagePaths.push(assetPath);
		}
		if (parsedImagePaths.length > 30) warnings.push("解析出的图片超过 30 张，仅前 30 张进入笔记正文");
		let snapshotPath;
		if (parsed.text.trim()) {
			snapshotPath = `snapshots/${sourceId}.txt`;
			snapshots[snapshotPath] = parsed.text;
		}
		const source = {
			id: sourceId,
			kind: options.sourceKind,
			uri: options.sourceUri ?? originalName,
			title,
			...parsed.author ? { author: parsed.author } : {},
			...parsed.publishedAt ? { publishedAt: parsed.publishedAt } : {},
			retrievedAt: now,
			contentHash: sha256(parsed.text.trim() ? parsed.text : options.original ?? ""),
			...snapshotPath ? { snapshot: snapshotPath } : {},
			mimeType: parsed.mimeType || mimeForPath(originalName),
			...options.original ? { size: options.original.byteLength } : {},
			...originalAssetPath ? { originalIncluded: true } : {}
		};
		let blocks = [];
		let metadata = emptyMetadata();
		let noteTitle = title;
		let summary = clampText(parsed.text.replace(/\s+/g, " ").trim(), 180);
		let usedAi = false;
		const providerKind = this.settings.get().provider;
		const parseMode = importOptions.parseMode === "local" || importOptions.parseMode === "ai"
			? importOptions.parseMode
			: "auto";
		const configuredMaxChars = Number(importOptions.maxAiChars);
		const aiMaxChars = Number.isFinite(configuredMaxChars) && configuredMaxChars >= 0
			? Math.floor(configuredMaxChars)
			: 0;
		if (parsed.text.trim() && parseMode !== "local") try {
			const { provider } = this.providerFor(undefined, "ingest.normalize");
			const input = {
				sourceId,
				title,
				text: parsed.text,
				pages: parsed.pages,
				maxChars: aiMaxChars
			};
			const result = await runIngestNormalize(provider, input);
			warnings.push(...result.warnings);
			const materialized = materializeEnrichment(result.result, input);
			noteTitle = clampText(materialized.title || title, 500);
			summary = clampText(materialized.summary || summary, 5e3);
			metadata = {
				...materialized.metadata,
				status: "needs_review",
				types: materialized.metadata.types.length ? materialized.metadata.types : ["detail_note"]
			};
			blocks = materialized.blocks;
			usedAi = true;
		} catch (error) {
			warnings.push(`AI 整理未完成，已保留原文块：${error.message}`);
		}
		if (!blocks.length) {
			blocks = fallbackBlocks(parsed, sourceId);
			metadata = {
				...emptyMetadata(),
				status: "unorganized"
			};
			if (!blocks.length) {
				if (parsed.kind === "image" && originalAssetPath) blocks.push({
					id: newBlockId(),
					type: "image",
					version: 1,
					data: {
						assetPath: originalAssetPath,
						alt: parsed.title || "来源图片"
					},
					sourceRefs: [{ sourceId }],
					origin: "source_excerpt",
					status: "accepted"
				});
				else {
					const message = parsed.kind === "audio" ? "未生成转写，原始音频已保留。切换到 DeepSeek 并配置 API Key 后可重新导入并转写。" : parsed.kind === "video" ? "视频原件已保留；当前版本不做画面识别，请先导入音频或字幕文本。" : parsed.kind === "pdf" ? "未提取到正文，原始 PDF 已保留。切换到 DeepSeek 并配置 API Key 后可重新导入并作 OCR 识别。" : "未提取到正文，原始文件已保留。";
					blocks.push({
						id: newBlockId(),
						type: "callout",
						version: 1,
						data: {
							tone: "warning",
							title: "暂未生成正文",
							text: message
						},
						sourceRefs: [{ sourceId }],
						origin: "normalized",
						status: "accepted"
					});
				}
			}
		}
		if (parsed.kind === "image" && originalAssetPath && !blocks.some((block) => block.data.assetPath === originalAssetPath)) blocks.push({
			id: newBlockId(),
			type: "image",
			version: 1,
			data: {
				assetPath: originalAssetPath,
				alt: parsed.title || "来源图片"
			},
			sourceRefs: [{ sourceId }],
			origin: "source_excerpt",
			status: "accepted"
		});
		const appendedImages = imageBlocks({
			...parsed,
			images: parsed.images.slice(0, 30)
		}, parsedImagePaths);
		for (const imageBlock of appendedImages) {
			if (imageBlock.data.assetPath === originalAssetPath) continue;
			blocks.push(imageBlock);
		}
		if (!blocks.length) throw new Error("没有可写入的笔记内容：未提取到正文，且没有可保留的图片");
		const manifest = createNoteManifest(newNoteId(), noteTitle, metadata, now);
		manifest.summary = summary;
		manifest.updatedAt = now;
		manifest.files.assets = Object.keys(assets);
		manifest.files.snapshots = Object.keys(snapshots);
		const pkg = {
			manifest,
			blocks,
			sources: [source],
			relations: [],
			assets,
			snapshots
		};
		const filePath = join(this.libraryDir, `${manifest.noteId}.not`);
		try {
			await writeNotPackage(filePath, pkg);
		} catch (error) {
			throw error;
		}
		this.notePaths.set(manifest.noteId, filePath);
		this.index.indexNote(pkg, filePath);
		return {
			ok: true,
			noteId: manifest.noteId,
			title: noteTitle,
			warnings,
			usedAi,
			provider: providerKind
		};
	}
	selectExportPackage(pkg, blockIds) {
		if (!blockIds || blockIds.length === 0) return pkg;
		const selected = new Set(blockIds);
		const blocks = pkg.blocks.filter((block) => selected.has(block.id));
		if (blocks.length === 0) throw new Error("未选择任何内容块");
		return {
			...pkg,
			manifest: {
				...pkg.manifest,
				title: `${pkg.manifest.title}（节选）`
			},
			blocks
		};
	}
	async splitNote(noteId, indexes) {
		await this.init();
		try {
			const { pkg } = await this.get(noteId);
			const packages = splitNotePackages(pkg, {
				indexes: Array.isArray(indexes) ? indexes : undefined
			});
			if (packages.length === 0) return {
				ok: false,
				error: "未找到可拆分的小节标题"
			};
			if (!Array.isArray(indexes) && packages.length < 2) return {
				ok: false,
				error: "未找到两个以上的小节标题；请先在笔记中建立小节标题"
			};
			const notes = [];
			for (const nextPackage of packages) {
				const saved = await this.save(nextPackage);
				if (!saved.ok) return {
					ok: false,
					error: saved.error ?? "拆分保存失败"
				};
				notes.push({
					id: saved.pkg.manifest.noteId,
					title: saved.pkg.manifest.title,
					blockCount: saved.pkg.blocks.length
				});
			}
			return {
				ok: true,
				notes
			};
		} catch (error) {
			return {
				ok: false,
				error: error.message
			};
		}
	}
	async mergeNotes(noteIds, title) {
		await this.init();
		if (!Array.isArray(noteIds) || noteIds.length < 2) return {
			ok: false,
			error: "至少选择两篇笔记才能合并"
		};
		const uniqueIds = [...new Set(noteIds)];
		if (uniqueIds.length < 2) return {
			ok: false,
			error: "至少选择两篇不同的笔记才能合并"
		};
		try {
			const packages = [];
			for (const noteId of uniqueIds) packages.push((await this.get(noteId)).pkg);
			const { note, warnings } = mergeNotePackages(packages, title);
			const saved = await this.save(note);
			if (!saved.ok) return {
				ok: false,
				error: saved.error ?? "合并保存失败"
			};
			return {
				ok: true,
				noteId: saved.pkg.manifest.noteId,
				title: saved.pkg.manifest.title,
				blockCount: saved.pkg.blocks.length,
				warnings
			};
		} catch (error) {
			return {
				ok: false,
				error: error.message
			};
		}
	}
	async exportNot(noteId, blockIds, owner) {
		const { pkg } = await this.get(noteId);
		const selected = this.selectExportPackage(pkg, blockIds);
		const options = {
			title: "导出 .not",
			defaultPath: join(this.exportDir(), `${selected.manifest.title}.not`),
			filters: [{
				name: "知匣笔记",
				extensions: ["not"]
			}]
		};
		const chosen = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
		if (chosen.canceled || !chosen.filePath) return {
			ok: false,
			error: "已取消"
		};
		if (blockIds && blockIds.length > 0) await writeNotPackage(chosen.filePath, selected);
		else {
			const sourcePath = this.notePaths.get(noteId) ?? join(this.libraryDir, `${noteId}.not`);
			copyFileSync(sourcePath, chosen.filePath);
		}
		return {
			ok: true,
			path: chosen.filePath
		};
	}
	async exportQuizHtml(quiz, owner) {
		const safeTitle = (String(quiz.noteTitle ?? "").trim() || "知匣自测卷").replace(/[\\/:*?"<>|]/g, "_").slice(0, 80) || "知匣自测卷";
		const options = {
			title: "导出 HTML 自测卷",
			defaultPath: join(this.exportDir(), `${safeTitle}-自测卷.html`),
			filters: [{
				name: "HTML 文档",
				extensions: ["html"]
			}]
		};
		const chosen = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
		if (chosen.canceled || !chosen.filePath) return {
			ok: false,
			error: "已取消"
		};
		try {
			writeFileSync(chosen.filePath, renderQuizHtml(quiz), "utf8");
		} catch (error) {
			const code = error?.code ? `${error.code} ` : "";
			return {
				ok: false,
				error: `无法写入所选位置（${code}${error?.message ?? "未知错误"}）。请选择应用数据目录中的“导出”文件夹或其他可写目录后重试。`
			};
		}
		return {
			ok: true,
			path: chosen.filePath
		};
	}
	async exportDocx(noteId, blockIds, template, owner) {
		const { pkg } = await this.get(noteId);
		const selected = this.selectExportPackage(pkg, blockIds);
		const buffer = await buildDocx(selected, { template: normalizeExportTemplate(template) });
		const options = {
			title: "导出 Word",
			defaultPath: join(this.exportDir(), `${selected.manifest.title}.docx`),
			filters: [{
				name: "Word 文档",
				extensions: ["docx"]
			}]
		};
		const chosen = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
		if (chosen.canceled || !chosen.filePath) return {
			ok: false,
			error: "已取消"
		};
		writeFileSync(chosen.filePath, buffer);
		return {
			ok: true,
			path: chosen.filePath
		};
	}
	async exportPdf(noteId, blockIds, template, owner) {
		const { pkg } = await this.get(noteId);
		const selected = this.selectExportPackage(pkg, blockIds);
		const resolvedTemplate = normalizeExportTemplate(template);
		const options = {
			title: "导出 PDF",
			defaultPath: join(this.exportDir(), `${selected.manifest.title}.pdf`),
			filters: [{
				name: "PDF 文档",
				extensions: ["pdf"]
			}]
		};
		const chosen = owner ? await dialog.showSaveDialog(owner, options) : await dialog.showSaveDialog(options);
		if (chosen.canceled || !chosen.filePath) return {
			ok: false,
			error: "已取消"
		};
		const html = renderNoteHtml(selected, resolvedTemplate);
		const tempHtml = join(tmpdir(), `zhixia-export-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
		writeFileSync(tempHtml, html, "utf8");
		const win = new BrowserWindow({
			show: false,
			webPreferences: {
				sandbox: true,
				nodeIntegration: false,
				contextIsolation: true
			}
		});
		try {
			await win.loadFile(tempHtml);
			await new Promise((resolve) => setTimeout(resolve, 200));
			const buffer = await win.webContents.printToPDF({
				printBackground: true,
				pageSize: "A4",
				margins: PRINT_PAGE_MARGINS[resolvedTemplate],
				displayHeaderFooter: true,
				headerTemplate: "<div></div>",
				footerTemplate: "<div style=\"font-size:8px;color:#888;width:100%;text-align:center;\"><span class=\"pageNumber\"></span> / <span class=\"totalPages\"></span></div>"
			});
			writeFileSync(chosen.filePath, buffer);
			return {
				ok: true,
				path: chosen.filePath
			};
		} catch (error) {
			return {
				ok: false,
				error: error.message
			};
		} finally {
			win.destroy();
			try {
				rmSync(tempHtml, { force: true });
			} catch {}
		}
	}
}


