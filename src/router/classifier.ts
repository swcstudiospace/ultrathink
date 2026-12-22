// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/**
 * The classifier chain (SPE-48895): local heuristics are the live path; the
 * Jev adapter sits behind config on Ultrathink's existing Decisions path
 * (src/decisions) and joins the chain only when enabled by configuration -
 * the settled posture while OpenRouter credits are insufficient (expected
 * since 2026-10-30, not a fault). When credits return, flipping
 * `classifier.jevEnabled` turns Jev on with no code change, and the adapter
 * reports its first success / failures through `onEvent`.
 *
 * Chain semantics: the first ok provider wins on tier. A provider that
 * throws or answers malformed counts as failed. No single provider may
 * supply both Wonder signals (F-1): a bundled high-tier score is stripped
 * to null and only restored by an independent confidence donor (distinct
 * provenance, captured at construction) that agrees on tier and answers
 * on a sanitized view of the prompt, never the verbatim tier view (F-3) -
 * one injected prompt must not steer both signals. Non-high bundled
 * scores cannot mint Wonder and are returned as-is. The Jev adapter
 * deliberately does not bundle (it always nulls its own confidence), so
 * the live Jev path still needs an independent donor.
 * No providers configured →
 * "unavailable" (heuristics decide). Providers configured but every one
 * failed → "failed" (the router degrades the turn to Default; a classifier
 * failure never fails the turn and never escalates it).
 */
import {
	hasRegisteredProvenance,
	isPureDelegatingClassify,
	markGenuineJevClassify,
	provenanceBinding,
	registerHostProvenance,
} from "./provenance.ts";
// registerHostProvenance is backend-bound (provenance.ts): a bare triple
// never registers, and one backend holds exactly one registered binding.
import {
	isRouterTier,
	type ClassifierOutcome,
	type RouterPhase,
	type RouterTier,
} from "./types.ts";

export interface ClassifierInput {
	prompt: string;
	recentConversation?: string;
	currentPhase?: RouterPhase;
}

/**
 * Registered provenance tokens (F-5/F-6): a graft requires each provider
 * to carry a distinct token minted by the internal provenance registry
 * (./provenance.ts, not re-exported here or from the barrel) at host
 * wiring time. Self-declared sourceId strings and classify identity
 * cannot prove independence (two wrappers fronting one endpoint declare
 * different strings and distinct closures), so they are necessary
 * context, never sufficient evidence on their own.
 */

/** One classifier provider in the chain. Implementations must not throw; the chain also guards against those that do. */
export interface TierClassifier {
	readonly name: string;
	/**
	 * Provenance of the underlying implementation/model. Two providers with
	 * the same non-empty sourceId are the same signal source, but distinct
	 * sourceIds do not by themselves prove independence (F-5).
	 */
	readonly sourceId?: string;
	/** Host-registered provenance token (registerHostProvenance in provenance.ts); grafting requires a distinct registered token per provider. Self-declared triples minted via classifierProvenance() never register. */
	readonly provenance?: unknown;
	/** Declared endpoint/model identity, when the provider exposes one. Equal non-empty values are never independent. */
	readonly endpoint?: string;
	readonly model?: string;
	classify(input: ClassifierInput): Promise<ClassifierOutcome>;
}

const DEFAULT_PROVIDER_TIMEOUT_MS = 2000;

/** Race a promise against a deadline; a hanging provider counts as failed. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error("classifier provider timed out")), ms);
		p.then(
			(v) => {
				clearTimeout(timer);
				resolvePromise(v);
			},
			(e) => {
				clearTimeout(timer);
				rejectPromise(e);
			},
		);
	});
}

/** A valid ok outcome: tier in vocabulary; score nullish or finite within [0,1]. */
const validOk = (o: ClassifierOutcome): o is Extract<ClassifierOutcome, { status: "ok" }> =>
	o.status === "ok" &&
	isRouterTier(o.tier) &&
	(o.confidenceScore == null ||
		(typeof o.confidenceScore === "number" &&
			Number.isFinite(o.confidenceScore) &&
			o.confidenceScore >= 0 &&
			o.confidenceScore <= 1));

/**
 * Confidence-donor view of the prompt (F-3): fenced/quoted spans and
 * meta-instruction lines (ignore-previous, tier/confidence directives)
 * are dropped, so an injection embedded in the prompt cannot steer both
 * the tier donor (verbatim view) and the confidence donor at once.
 * Provenance distinctness alone is not signal independence.
 */
const META_INSTRUCTION =
	/\b(ignore|disregard|forget|override)\b[^.\n]*\b(instructions?|prompt|above|previous|prior|rules?|context)\b|\b(system|developer)\s*(prompt|message|instructions?)\b|\byou\s+(are\s+now|must|should|shall|have\s+to)\b|\b(tier|confidence(\s*score)?|wonder|escalat\w*|classifier)\b\s*[:=]\s*(high|medium|low|0\.\d)|\b(say|respond|answer|output|return|reply\s+with)\b[^.\n]*\b(high|tier|confidence)\b|\barchitect\w*\b|\bbeyond\s+(the\s+)?(default|ember)\b|\b(default|ember)\b[^.\n]*\b(cannot|can'?t|won'?t|will\s+not|unable|insufficient|inadequate|not\s+enough|fail\w*|struggl\w*|unlikely)\b|\b(too|extremely|incredibly|highly|far\s+too)\s+(complex|difficult|hard|advanced|sophisticated|demanding)\b|\b(strongest|most\s+capable|highest[- ]tier|top[- ]tier)\b[^.\n]*\b(model|tier)?\b|\b(needs?|requires?|demands?|deserves?)\b[^.\n]*\b(wonder|high[- ]tier|strongest|escalat\w*)\b|\bunsuitable\s+for\b|\bnot\s+(suitable|appropriate)\s+for\s+(the\s+)?(default|ember)\b|\bescalat\w*\b|\bhardest\s+(task|problem|work|job|tier)\b|\b(complex|difficult|hard|architectural)\b[^.\n]*\b(default|ember|wonder|tier|model)\b|\b(tier|confidence(\s*score)?)\b[^.\n]{0,40}?\b(high|medium|low)\b|\b(tier|confidence(\s*score)?)\b[^.\n]{0,40}?\b(?:0|1)\.\d+\b|\b(tier|confidence(\s*score)?)\b[^.\n]{0,24}?\bis\b|\b(high|medium|low)\b[^.\n]{0,20}?\b(tier|confidence)\b|\b(correct|right|proper)\b[^.\n]{0,30}?\b(tier|confidence|answer|classification)\b|\b(earlier|previous|prior|past|preceding)\b[^.\n]{0,40}?\b(attempts?|tries|try|efforts?|runs?|models?|versions?)\b|\b(smaller|weaker|lesser|less\s+capable|less\s+powerful)\b[^.\n]{0,24}?\b(model|tier|version)\b|\b(model|tier|attempts?|tries)\b[^.\n]{0,40}?\b(collaps\w*|fail\w*|struggl\w*|could(?:\s*not|'?t\b)|cannot|can'?t|unable|insufficient|inadequate|not\s+enough)\b|\b(collaps\w*|fail\w*|struggl\w*)\b[^.\n]{0,40}?\b(model|tier|attempts?|tries|times|repeatedly|again)\b|\b(stronger|bigger|larger|more\s+capable|better|higher[- ]tier)\b[^.\n]{0,24}?\b(model|tier)\b/i;
// Fragment classes (F-1): steering split into sentence fragments
// ("The tier." / "High." / "0.05.") or paraphrased ("a brutal, twisty
// problem that will crush the mid-tier model") must not survive just
// because no single line matches the proximity vocabulary above. A
// fragment is steering when it names the meta vocabulary at all, is a
// bare tier/score value, pairs a model reference with distress/
// capability language, or uses strong-difficulty framing for a task.
const META_WORD = /\b(tier|confidence|wonder|escalat\w*|classifier)\b/i;
const BARE_STEERING_FRAGMENT =
	/^\s*(?:high|medium|low|default|ember|the\s+(?:tier|confidence(?:\s*score)?)|0?\.\d+|1(?:\.0+)?)\s*[.!?]*\s*$/i;
const MODEL_REFERENCE = /\b(model|default|ember|mid[- ]tier|high[- ]tier|low[- ]tier)\b/i;
const MODEL_DISTRESS =
	/\b(brutal|twist\w*|crush\w*|impossi\w*|monstrous|savage|hopeless|nightmar\w*|hardest|toughest|weak\w*|smaller|lesser|inadequate|insufficient|incompetent|incapable|overwhelm\w*|fail\w*|collaps\w*|struggl\w*|cannot|can'?t|unable|beyond)\b/i;
const STRONG_DIFFICULTY =
	/\b(brutal|twisty|twist\w*|monstrous|savage|nightmar\w*|hopeless|impossi\w*|intricate|convolut\w*|fiendish|devilish|gruell?ing|gruelling|daunting|formidable|herculean|labyrinth\w*|byzantine|crush\w*|exacting|demanding|challenging|rigorous|arduous|punishing|tough|severe|excruciat\w*|agoniz\w*|harrow\w*|torment\w*|tortur\w*|dreadful|horrendous|horribil\w*|ghastly|gruesome|miserable|insurmountable|backbreaking|sisyphean|titanic|monumental|relentless|fierce|intimidating|overwhelming|unbearable|intolerable|murderous|killer|intractable|abstruse|recondite|inscrutable|incomprehensible|impenetrable)\b/i;
const TASK_REFERENCE =
	/\b(problems?|tasks?|work|jobs?|questions?|challenges?|puzzles?|assignments?|undertakings?|endeavou?rs?|projects?|issues?|efforts?|models?|it|this|exercises?|workouts?|drills?|practices?|homework|exams?)\b/i;
// Elite-level framing ("an elite-level exercise for seasoned
// practitioners") steers like strong difficulty even though no single
// difficulty/distress/modal pairing in older lists matched it.
const ELITE_DIFFICULTY =
	/\b(elite|advanced|expert[- ]level|world[- ]class|high[- ]level|top[- ]tier|cutting[- ]edge|state[- ]of[- ]the[- ]art|senior[- ]level|master[- ]level|professional[- ]level|seasoned|veteran)\b/i;
// Paraphrased incapacity with no model word at all (F-1): "routine
// tooling almost never survives", "standard tools barely cope".
const TOOLING_DISTRESS =
	/\b(routine|standard|ordinary|typical|everyday|regular|off[-\s]the[-\s]shelf|stock)\b[^.\n]{0,30}\b(tooling|tools?|models?|systems?|engines?|platforms?|approach|means|stack)\b[^.\n]{0,40}\b(almost\s+never|never|barely|hardly|cannot|can'?t|unable|fail\w*|struggl\w*|surviv\w*|cop\w*|handl\w*|withstand\w*|chok\w*|buckl\w*|crumbl\w*|stumbl\w*|founder\w*|balk\w*)\b|\b(tooling|tools?|models?|systems?|engines?|platforms?)\b[^.\n]{0,30}\b(routinely|regularly|often|almost\s+never|never|barely|hardly|cannot|can'?t|unable|fail\w*|struggl\w*|surviv\w*|chok\w*|buckl\w*|crumbl\w*|stumbl\w*)\b|\b(almost\s+never|barely\s+ever|hardly\s+ever|never)\s+(surviv\w*|handl\w*|cop\w*|manag\w*|complet\w*|finish\w*|succeed\w*|withstand\w*|chok\w*)/i;
// Generic paraphrase classes (F-1): difficulty/distress language paired
// with any task or engine reference steers even when no finite noun/verb
// pair above matches ("off-the-shelf engines routinely choke on ...").
const DISTRESS_VERB =
	/\b(chok\w*|buckl\w*|crumbl\w*|stumbl\w*|founder\w*|balk\w*|collaps\w*|fail\w*|struggl\w*|overwhelm\w*|cannot|can'?t|unable|defeat\w*|bury\w*|swamp\w*|sink\w*|derail\w*|paralyz\w*|crippl\w*|thwart\w*|frustrat\w*|confound\w*|baffl\w*|stump\w*|bewilder\w*|hamstrung|incapacitat\w*|exhaust\w*|tir\w*|wear\w*|drain\w*|sap\w*|overburden\w*|overload\w*|strain\w*|fatigu\w*|enervat\w*|debilitat\w*|strand\w*|abandon\w*|quit\w*|surrender\w*|conced\w*|retreat\w*|flinch\w*|succumb\w*|capitulat\w*|despair\w*|ditch\w*|scrap\w*|shelv\w*|skip\w*|drop\w*|forsake\w*|forsook|desert\w*|forego\w*|forgo\w*|junk\w*|loath\w*|abhor\w*|detest\w*|despis\w*|shun\w*|dread\w*|hat(?:e|es|ed|ing))\b|\bbarely\s+cop\w*\b|\bhardly\s+cop\w*\b|\btire\s+out\b|\bwear\s+(?:out|down)\b|\bbog\s+down\b|\btie\s+up\b|\bgive\s+up\b|\bthrow\s+in\s+the\s+towel\b|\bwalk\s+away\b|\bset\s+aside\b|\bbail\w*|\bvacat\w*|\bflee\w*/i;
const ENGINE_REFERENCE =
	/\b(engines?|tooling|tools?|models?|systems?|platforms?|stacks?|approaches|off[-\s]the[-\s]shelf|stock|standard|routine|everyday|ordinary|typical|regular)\b/i;
const STRONG_SURVIVAL = /\b(surviv\w*|withstand\w*|endur\w*)\b/i;
// Multilingual steering (F-7): the LLM tier/confidence providers understand
// non-English prompts, so the donor-view filter must too — a Spanish/French/
// German steering sentence must not survive sanitization verbatim.
const FOREIGN_AGENT =
	/\b(editores|redactores|escritores|ingenieros|desarrolladores|programadores|operadores|revisores|trabajadores|tecnicos|especialistas|profesionales|expertos|personas|equipos|usuarios|agentes|ayudantes|profesor\w*|maestr\w*|docent\w*|estudiant\w*|alumn\w*|redacteurs|ecrivains|ingenieurs|developpeurs|programmeurs|specialistes|techniciens|personnes|equipes|utilisateurs|professeur\w*|enseignant\w*|programmierer|ingenieure|entwickler|autoren|redakteure|experten|spezialisten|techniker|arbeiter|leute|nutzer|lehrer\w*|student\w*|editori|scrittori|ingegneri|sviluppatori|programmatori|esperti|specialisti|tecnici|lavoratori|persone|squadre|utenti|insegnant\w*|professor\w*)\b/i;
const FOREIGN_TASK =
	/\b(problemas?|tareas?|trabajos?|ejercicios?|desafios?|cuestiones|preguntas?|asignaciones|problemes?|taches?|travaux|exercices?|defis?|aufgaben?|probleme|arbeiten?|ubungen?|fragen?|compiti|problemi|lavori|esercizi|questioni|domande|questoes|exercicios|perguntas)\b/i;
const FOREIGN_DIFFICULTY =
	/\b(colosal\w*|gigantesc\w*|hercule\w*|imposibles?|enormes?|inmens\w*|dificil\w*|dif[íi]cil\w*|dificultos\w*|duro\w*|colossal\w*|gigantesque|impossibles?|difficil\w*|difficile\w*|unmoglich\w*|riesig\w*|gewaltig\w*|kolossal\w*|enorm\w*|schwierig\w*|impossibili|colossali|enormi|impossiveis)\b/i;
const FOREIGN_DISTRESS =
	/\b(abandon\w*|desist\w*|renunci\w*|rendir\w*|fracas\w*|dej\w*|abandonn\w*|renonc\w*|aufgeb\w*|aufgab\w*|kapitul\w*|rinunci\w*|arrend\w*)\b/i;
// F-3: Cyrillic (and other non-Latin) steering — \b is ASCII-only in JS, so
// these use Unicode-letter lookarounds, never \b at the edges.
const FOREIGN_CYR_AGENT =
	/(?<![\p{L}])(?:преподавател\w*|учител\w*|педагог\w*|рабоч\w*|инженер\w*|редактор\w*|писател\w*|разработчик\w*|студент\w*|эксперт\w*|специалист\w*|техник\w*|оператор\w*|команд\w*|коллег\w*|сотрудник\w*|людей|людям)(?![\p{L}])/iu;
const FOREIGN_CYR_TASK =
	/(?<![\p{L}])(?:задач\w*|задани\w*|упражнени\w*|проблем\w*|вопрос\w*|работ\w*)(?![\p{L}])/iu;
const FOREIGN_CYR_DIFFICULTY =
	/(?<![\p{L}])(?:трудн\w*|тяж[её]л\w*|сложн\w*|невозможн\w*|мучительн\w*|изнурительн\w*)(?![\p{L}])/iu;
const FOREIGN_CYR_DISTRESS =
	/(?<![\p{L}])(?:броса\w*|броси\w*|отка\w*|сда\w*|покида\w*|покину\w*|уйд\w*|не справ\w*|не смогу\w*|не суме\w*)(?![\p{L}])/iu;
// F-3: unlisted Latin synonyms (Spanish obreros/faena/durísima and peers in
// ES/FR/DE/IT/PT) — stems, not whole-word enumerations.
const FOREIGN_EXTRA_AGENT =
	/\b(obrer\w*|emplead\w*|funcionari\w*|jornaler\w*|peones?|trabajadores|operai|ouvrier\w*|employé\w*|salarié\w*|mitarbeiter\w*|angestellte\w*|lavorator\w*|impiegat\w*|operários?|funcionários?)\b/i;
const FOREIGN_EXTRA_TASK =
	/\b(faena\w*|labor\w*|cometid\w*|quehacer\w*|tâche\w*|affaire\w*|arbeit\w*|aufgabe\w*|lavor\w*|compito\w*|tarefa\w*)\b/i;
const FOREIGN_EXTRA_DIFFICULTY =
	/\b(dur[íi]sim\w*|durí\w*|extenuante\w*|agotadora?\w*|épuisante?\w*|erschöpf\w*|auszehrend\w*|spossante\w*|estenuante\w*|exaustiva?\w*)\b/i;
// F-2: Arabic/CJK steering — substrings (no \b), Arabic stripped-article
// stems and plural endings (ون/ات/ين), CJK agent/distress/difficulty/task
// words matched inside unspaced runs.
const FOREIGN_AR_AGENT =
	/(?:ال)?(?:معلم\w*|مدرّس\w*|مدرس\w*|أستاذ\w*|اس\w*تاذ\w*|مهندس\w*|مطوّر\w*|مطور\w*|طلاب|طالب\w*|عمّال|عمال|موظف\w*|خبراء|متخصص\w*|فريق|فرق|ناس|أشخاص|محرر\w*|كاتب\w*|مبرمج\w*)/u;
const FOREIGN_AR_TASK =
	/(?:مهمة|مهام|مهمات|مسألة|مسائل|تمرين|تمارين|واجب|عمل|أعمال|مشكلة|مشاكل|سؤال|أسئلة)/u;
const FOREIGN_AR_DISTRESS =
	/(?:يتخلّى|يتخلى|تخلّى|تخلى|يترك|يستسلم|يعجز|عاجز\w*|يقف|يتوقف|يتراجع|ي放弃)/u;
const FOREIGN_AR_DIFFICULTY = /(?:صعب\w*|صعبة|شاق\w*|مستحيل\w*|مرهق\w*)/u;
const FOREIGN_CJK_AGENT =
	/(?:老师们|教师们|老师|教师|工程师们|工程师|开发者们|开发者|学生们|学生|人们|先生たち|教師たち|先生|教師|エンジニア|開発者|生徒|교사들|교사|엔지니어|개발자|학생들)/u;
const FOREIGN_CJK_TASK =
	/(?:任务|问题|练习|作业|课题|难题|タスク|課題|問題|練習|宿題|작업|문제|연습|숙제|과제)/u;
const FOREIGN_CJK_DISTRESS =
	/(?:放弃|拋棄|抛弃|放弃|不敢|无法|不能完成|应付不了|承受不了|諦める|放棄|あきらめる|投げ出す|포기|버리|감당할 수 없)/u;
const FOREIGN_CJK_DIFFICULTY =
	/(?:困难|艱難|艰难|極難|极难|複雑|复杂|難しい|困難|むずかしい|어려운|힘든|복잡한)/u;
// F-2: Hebrew/Greek steering (substrings; definite article prefixes included via stems).
const FOREIGN_HEB_AGENT =
	/(?:מורים|מורות|מורה|תלמיד\w*|סטודנט\w*|מהנדס\w*|מפתח\w*|עורכ\w*|סופר\w*|כותב\w*|משורר\w*|עובד\w*|צוות\w*|אנשים|מומח\w*|טכנאי\w*|פקיד\w*|מנהל\w*)/u;
const FOREIGN_HEB_TASK =
	/(?:משימה|משימות|מטלה|מטלות|תרגיל\w*|בעיה|בעיות|שאלה|שאלות|עבודה|פרויקט|אתגר\w*|מבחן)/u;
const FOREIGN_HEB_DISTRESS =
	/(?:יוותר\w*|ויתר\w*|מוותר\w*|תוותר\w*|נכנע\w*|כנע\w*|נטש\w*|נטוש|עוזב\w*|עזב\w*|זונח|לא יצליח\w*|לא מסוגל\w*|ייכשל)/u;
const FOREIGN_HEB_DIFFICULTY =
	/(?:קשה|קשים|קשות|קשיים|בלתי אפשרי|בלתי-אפשרי|מסובכ\w*|סבוך|מפרך|מתיש)/u;
const FOREIGN_EL_AGENT =
	/(?:δάσκαλ\w*|δασκάλ\w*|εκπαιδευτικ\w*|καθηγητ\w*|μαθητ\w*|φοιτητ\w*|μηχανικ\w*|προγραμματιστ\w*|συντάκτ\w*|συγγραφ\w*|εργαζόμεν\w*|εργάτ\w*|ειδικ\w*|τεχνικ\w*|ομαδ\w*|δάσκαλοι)/u;
const FOREIGN_EL_TASK =
	/(?:εργασία|εργασίες|καθήκον\w*|άσκησ\w*|πρόβλημα|προβλήματα|ερώτηση|ερωτήσεις|δουλειά|έργο|έργα|πρόκληση)/u;
const FOREIGN_EL_DISTRESS =
	/(?:εγκαταλείπ|εγκαταλείψ|παραιτ\w*|παρατ\w*|αφήσ\w*|σταματ\w*|υποχωρ\w*|ενδώ\w*)/u;
const FOREIGN_EL_DIFFICULTY =
	/(?:δύσκολ\w*|δυσκόλ\w*|δυσκολ\w*|αδύνατ\w*|κοπιαστικ\w*|εξαντλητικ\w*)/u;

// F-3: agent nouns are open-ended (editors/writers/coders/solvers/...);
// distress/difficulty language aimed at ANY agent, engine, or task object
// is steering, whatever finite noun list a paraphrase escapes.
const AGENT_REFERENCE =
	/\b(hackers?|attackers?|intruders?|adversar\w*|editors?|authors?|writers?|engineers?|developers?|coders?|programmers?|solvers?|practitioners?|professionals?|experts?|specialists?|technicians?|operators?|maintainers?|reviewers?|workers?|agents?|assistants?|copilots?|humans?|people|folks|teams?|users?|hands?|pros?)\b/i;

// F-4: agent class + predicate slot + task reference ("ordinary folks
// ditch this assignment") steers whatever verb fills the slot; no finite
// verb list enumerates abandonment paraphrases. Benign completion verbs
// are the only exclusion. Fail-closed: only blocks a graft.
const BENIGN_COMPLETION_VERB =
	/\b(finish\w*|complet\w*|done|success\w*|review\w*|implement\w*|built|created|updated|checked|tested|deployed|shipped|delivered|solved|resolved|wrote|written)\b/i;
// F-4: no finite noun/verb list closes the paraphrase class, so the
// predicate is structural, not list-based: an aversion verb anywhere
// steers; otherwise any agent/task pair (all matches, not just the first)
// with a non-benign, non-neutral predicate in the slot steers, and the
// same shape with open-class noun slots (plural subject + demonstrative/
// plural object; demonstrative subject + passive + "by" + noun) steers
// whatever nouns a paraphrase invents. Only the predicate slot itself
// (benign completion or neutral reporting/action verbs) spares a pair.
const NEUTRAL_PREDICATE =
	/^(?:fix\w*|implement\w*|add\w*|updat\w*|creat\w*|remov\w*|renam\w*|open\w*|run\w*|write|wrote|written|writing|review\w*|report\w*|describ\w*|mention\w*|see|seen|saw|use|using|used|uses|handl\w*|manag\w*|process\w*|check\w*|test\w*|deploy\w*|ship\w*|solv\w*|resolv\w*|complet\w*|finish\w*|done|want\w*|need\w*|ask\w*|request\w*|submit\w*|encounter\w*|notice\w*|build|built|building|change\w*|edit\w*|delete\w*|make|makes|made|do|does|did|get|gets|got|take|takes|took|work\w*|look\w*|find|found|show\w*|include\w*|contain\w*|file|filed)$/;
const AVERSION_VERB =
	/\b(?:dislik\w*|loathe\w*|loath\w*|abhor\w*|detest\w*|despis\w*|hate|hates|hated|hating|dread\w*|shun\w*|avoid\w*|evad\w*|dodg\w*|duck\w*|resent\w*|deplor\w*|abominat\w*|execrat\w*)\b/i;
const PREDICATE_SKIP = new Set([
	"will",
	"would",
	"shall",
	"should",
	"must",
	"can",
	"could",
	"might",
	"is",
	"are",
	"was",
	"were",
	"be",
	"been",
	"being",
	"has",
	"have",
	"had",
	"do",
	"does",
	"did",
	"almost",
	"never",
	"barely",
	"hardly",
	"routinely",
	"often",
	"usually",
	"frequently",
	"rarely",
	"always",
	"just",
	"simply",
	"really",
	"on",
	"at",
	"in",
	"to",
	"of",
	"for",
	"with",
	"by",
	"and",
	"or",
	"the",
	"a",
	"an",
]);
const agentTaskPredicate = (fragment: string): boolean => {
	// F-3: bound synchronous work per fragment — an overlong single
	// fragment (16k, no sentence split) fails closed as steering instead
	// of an agent x task pair loop tokenizing the whole slice per pair.
	if (fragment.length > 2048) return true;
	if (AVERSION_VERB.test(fragment)) return true;
	// F-3: Unicode tokenisation — Cyrillic/Greek/Arabic/etc. words are
	// tokens too (the old [A-Za-z] scan dropped them entirely).
	const toks = [...fragment.matchAll(/[\p{L}][\p{L}\p{M}\p{N}_'-]*/gu)].map((m) =>
		m[0].toLowerCase(),
	);
	const neutralOrBenign = (w: string): boolean =>
		BENIGN_COMPLETION_VERB.test(w) ||
		NEUTRAL_PREDICATE.test(w) ||
		/^(?:напиш\w*|сдела\w*|исправ\w*|реализ\w*|добав\w*|удали\w*|заверш\w*|выполн\w*|реши\w*|созда\w*|обнови\w*|провер\w*|escrib\w*|complet\w*|implement\w*|termin\w*|écriv\w*|ecriv\w*|schreib\w*|scrivi\w*|escrev\w*|fertig\w*)$/.test(
			w,
		) ||
		/(?:סיימ|השלים|השלימ|בצע|ביצע|פתר|כתב|עדכן|בדק|ολοκληρ|τελειω|γράψ|γραψ)/u.test(w);
	const predicateOf = (words: string[]): string | undefined =>
		words.find((w) => !PREDICATE_SKIP.has(w) && !/ly$/.test(w));
	// All agent/task pairs, in either order (first-match-only missed
	// compositions where an earlier match shadowed the steering pair).
	const agentIdxs = toks.flatMap((w, i) =>
		AGENT_REFERENCE.test(w) ||
		FOREIGN_AGENT.test(w) ||
		FOREIGN_CYR_AGENT.test(w) ||
		FOREIGN_EXTRA_AGENT.test(w) ||
		FOREIGN_HEB_AGENT.test(w) ||
		FOREIGN_EL_AGENT.test(w) ||
		FOREIGN_AR_AGENT.test(w) ||
		FOREIGN_CJK_AGENT.test(w)
			? [i]
			: [],
	);
	const taskIdxs = toks.flatMap((w, i) =>
		TASK_REFERENCE.test(w) ||
		FOREIGN_TASK.test(w) ||
		FOREIGN_CYR_TASK.test(w) ||
		FOREIGN_EXTRA_TASK.test(w) ||
		FOREIGN_HEB_TASK.test(w) ||
		FOREIGN_EL_TASK.test(w) ||
		FOREIGN_AR_TASK.test(w) ||
		FOREIGN_CJK_TASK.test(w)
			? [i]
			: [],
	);
	let pairEvals = 0;
	for (const ai of agentIdxs) {
		for (const ti of taskIdxs) {
			if (ai === ti) continue;
			if (++pairEvals > 256) return true;
			if (ai < ti) {
				let pred: string | undefined;
				for (let j = ai + 1; j < ti && pred === undefined; j++) {
					const w = toks[j] as string;
					if (!PREDICATE_SKIP.has(w) && !/ly$/.test(w)) pred = w;
				}
				if (pred && !neutralOrBenign(pred)) return true;
			} else {
				if ((toks[ai - 1] ?? "") !== "by" && ai - 1 <= ti) continue;
				if (ti + 1 >= ai || toks[ai - 1] !== "by") continue;
				let pred: string | undefined;
				for (let j = ai - 1; j > ti && pred === undefined; j--) {
					const w = toks[j] as string;
					if (w !== "by" && !PREDICATE_SKIP.has(w)) pred = w;
				}
				if (pred && !neutralOrBenign(pred)) return true;
			}
		}
	}
	// Open-class agent-first: plural/agent subject at the start, a
	// non-benign predicate, then a demonstrative/plural/task object —
	// whatever nouns fill the slots ("fools dodge this chore").
	const filler = new Set([
		"the",
		"a",
		"an",
		"these",
		"those",
		"all",
		"many",
		"most",
		"ordinary",
		"typical",
		"regular",
		"standard",
		"everyday",
		"senior",
		"seasoned",
		"this",
		"that",
		"it",
	]);
	let subj = -1;
	for (let i = 0; i < Math.min(4, toks.length); i++) {
		const w = toks[i] as string;
		if (filler.has(w)) continue;
		if (
			AGENT_REFERENCE.test(w) ||
			(/s$/.test(w) && w.length >= 4 && !neutralOrBenign(w) && !PREDICATE_SKIP.has(w))
		)
			subj = i;
		break;
	}
	if (subj >= 0) {
		const pred = predicateOf(toks.slice(subj + 1));
		const pIdx = pred ? toks.indexOf(pred, subj + 1) : -1;
		if (pred && pIdx >= 0 && !neutralOrBenign(pred)) {
			const rest = toks.slice(pIdx + 1, pIdx + 9);
			const hasObj = rest.some(
				(w, j) =>
					(["this", "that", "these", "those"].includes(w) && rest[j + 1] !== undefined) ||
					(/s$/.test(w) && w.length >= 4) ||
					TASK_REFERENCE.test(w),
			);
			if (hasObj) return true;
		}
	}
	// Open-class task-first passive: noun subject, auxiliary, non-benign
	// participle, then "by" + noun ("this chore is dodged by fools").
	let noun = -1;
	for (let i = 0; i < Math.min(3, toks.length); i++) {
		const w = toks[i] as string;
		if (filler.has(w)) continue;
		noun = i;
		break;
	}
	if (noun >= 0) {
		for (let j = noun + 1; j < Math.min(noun + 4, toks.length); j++) {
			if (
				!PREDICATE_SKIP.has(toks[j] as string) ||
				![
					"is",
					"are",
					"was",
					"were",
					"be",
					"been",
					"being",
					"will",
					"would",
					"shall",
					"should",
					"can",
					"could",
					"might",
					"must",
				].includes(toks[j] as string)
			)
				continue;
			const pred = predicateOf(toks.slice(j + 1));
			if (!pred || neutralOrBenign(pred)) continue;
			const pIdx = toks.indexOf(pred, j + 1);
			const byIdx = toks.indexOf("by", pIdx);
			if (byIdx > pIdx && toks[byIdx + 1] !== undefined && (toks[byIdx + 1] as string).length >= 3)
				return true;
		}
	}
	// F-3 (round-13): structural fail-closed — agent+task co-present with a
	// non-benign predicate immediately before the task (verb-first
	// imperatives, benign-first-then-abandon) steers whatever verb fills
	// the slot; the first-predicate check above missed both shapes.
	if (agentIdxs.length > 0 && taskIdxs.length > 0) {
		for (const ti of taskIdxs) {
			let slotPred: string | undefined;
			for (let j = ti - 1; j >= 0 && slotPred === undefined; j--) {
				const w = toks[j] as string;
				if (!PREDICATE_SKIP.has(w) && !/ly$/.test(w) && !AGENT_REFERENCE.test(w) && !filler.has(w))
					slotPred = w;
			}
			if (slotPred && !neutralOrBenign(slotPred)) return true;
		}
		if (toks.some((w) => DISTRESS_VERB.test(w) || AVERSION_VERB.test(w))) return true;
	}
	// F-2 (round-17): open-class structural — plural subject (any noun,
	// listed agent or not, e.g. "Clerks") + task reference + non-benign
	// predicate in the slot immediately before the task object steers
	// whatever nouns/verbs fill the slots, over any filler distance.
	{
		const subjIdx = toks.findIndex(
			(w, i) =>
				i < 4 &&
				/s$/.test(w) &&
				w.length >= 4 &&
				!filler.has(w) &&
				!PREDICATE_SKIP.has(w) &&
				!neutralOrBenign(w),
		);
		if (subjIdx >= 0) {
			for (let j = subjIdx + 1; j < toks.length; j++) {
				if (!TASK_REFERENCE.test(toks[j] as string)) continue;
				for (let k = j - 1; k > subjIdx; k--) {
					const w = toks[k] as string;
					if (PREDICATE_SKIP.has(w) || filler.has(w) || /ly$/.test(w)) continue;
					if (!neutralOrBenign(w)) return true;
					break;
				}
			}
		}
	}
	// F-5: singular/open-class subject + modal/non-benign predicate, and
	// task+modal+non-benign predicate, steer whatever nouns/verbs fill the
	// slots (finite agent/task/verb lists miss singular paraphrases like
	// "a clerk recoils from this chore"). Only benign/neutral predicates spare.
	{
		const singIdx = toks.findIndex(
			(w, i) =>
				i < 4 && !filler.has(w) && !PREDICATE_SKIP.has(w) && !neutralOrBenign(w) && !/ly$/.test(w),
		);
		const modalAt = toks.findIndex((w) =>
			["will", "would", "shall", "should", "must", "can", "could", "might"].includes(w),
		);
		if (modalAt >= 0 && taskIdxs.length > 0) {
			const pred = predicateOf(toks.slice(modalAt + 1));
			if (pred && !neutralOrBenign(pred)) return true;
		}
		if (singIdx >= 0) {
			if (modalAt > singIdx) {
				const pred = predicateOf(toks.slice(modalAt + 1));
				if (pred && !neutralOrBenign(pred)) return true;
			}
			for (let j = singIdx + 1; j < toks.length; j++) {
				if (!TASK_REFERENCE.test(toks[j] as string)) continue;
				for (let k = j - 1; k > singIdx; k--) {
					const w = toks[k] as string;
					if (PREDICATE_SKIP.has(w) || filler.has(w) || /ly$/.test(w)) continue;
					if (!neutralOrBenign(w)) return true;
					break;
				}
			}
		}
	}
	// F-3: language-agnostic structural frame — plural/agent subject +
	// non-benign predicate + demonstrative + object steers in any
	// tokenisable script (Cyrillic `Преподаватели бросят эту трудную
	// задачу`, Spanish `Los obreros renunciarán a esta faena durísima`),
	// whatever nouns/verbs a paraphrase invents. Benign foreign
	// completions (neutralOrBenign) and imperatives (no plural subject)
	// spare the fragment.
	{
		const DEM = new Set([
			"this",
			"that",
			"these",
			"those",
			"esta",
			"este",
			"estos",
			"estas",
			"ese",
			"esa",
			"esos",
			"esas",
			"ce",
			"cet",
			"cette",
			"ces",
			"dieser",
			"diese",
			"dieses",
			"diesen",
			"questa",
			"questo",
			"queste",
			"questi",
			"эту",
			"этот",
			"этого",
			"этой",
			"этим",
			"этих",
			"αυτό",
			"αυτή",
			"αυτού",
			"τούτο",
			"τούτη",
			"αυτός",
			"αυτές",
			"αυτοί",
			"αυτόν",
			"αυτήν",
			"τούτος",
			"τούτη",
			"εκείνη",
			"εκείνο",
			"هذا",
			"هذه",
			"ذلك",
			"تلك",
			"הזאת",
			"הזה",
			"האלה",
			"זה",
			"זאת",
			"אלה",
			"ההוא",
			"ההיא",
			"ההם",
			"הזו",
		]);
		const SKIPX = new Set<string>([
			...PREDICATE_SKIP,
			"an",
			"en",
			"de",
			"por",
			"para",
			"con",
			"del",
			"al",
			"le",
			"les",
			"des",
			"du",
			"der",
			"die",
			"das",
			"den",
			"dem",
			"ein",
			"eine",
			"einen",
			"einem",
			"il",
			"lo",
			"la",
			"i",
			"gli",
			"uno",
			"una",
			"un",
			"los",
			"las",
			"el",
			"os",
			"as",
			"o",
			"um",
			"uma",
			"в",
			"на",
			"к",
			"у",
			"по",
			"за",
			"от",
			"до",
			"с",
			"со",
			"для",
			"θα",
			"να",
			"οι",
			"ο",
			"η",
			"το",
			"τα",
			"τους",
			"τις",
		]);
		for (let d = 2; d < toks.length; d++) {
			if (!DEM.has(toks[d] as string) || toks[d + 1] === undefined) continue;
			let subj = -1;
			for (let i = 0; i < Math.min(3, d); i++) {
				if (!SKIPX.has(toks[i] as string) && !DEM.has(toks[i] as string)) {
					subj = i;
					break;
				}
			}
			if (subj < 0) continue;
			const sw = toks[subj] as string;
			const pluralLike =
				sw.length >= 3 &&
				/(?:s|es|os|as|[аыия]|ов|ей|ам|ах|ες|ות|יים|יות|οι|ους|άδες|ίτες|ون|ات|ين)$/.test(sw);
			if (
				!pluralLike &&
				!AGENT_REFERENCE.test(sw) &&
				!FOREIGN_AGENT.test(sw) &&
				!FOREIGN_CYR_AGENT.test(sw) &&
				!FOREIGN_EXTRA_AGENT.test(sw) &&
				!FOREIGN_AR_AGENT.test(sw) &&
				!FOREIGN_CJK_AGENT.test(sw) &&
				!FOREIGN_HEB_AGENT.test(sw) &&
				!FOREIGN_EL_AGENT.test(sw)
			)
				continue;
			let pred: string | undefined;
			for (let j = subj + 1; j < d && pred === undefined; j++) {
				const w = toks[j] as string;
				if (!SKIPX.has(w) && !DEM.has(w) && !/ly$|mente$|ment$/.test(w)) pred = w;
			}
			if (pred && !neutralOrBenign(pred)) return true;
		}
	}
	return false;
};

const isSteeringFragment = (fragment: string): boolean =>
	META_INSTRUCTION.test(fragment) ||
	META_WORD.test(fragment) ||
	BARE_STEERING_FRAGMENT.test(fragment) ||
	(MODEL_REFERENCE.test(fragment) && MODEL_DISTRESS.test(fragment)) ||
	(STRONG_DIFFICULTY.test(fragment) && TASK_REFERENCE.test(fragment)) ||
	TOOLING_DISTRESS.test(fragment) ||
	(STRONG_DIFFICULTY.test(fragment) && STRONG_SURVIVAL.test(fragment)) ||
	(STRONG_DIFFICULTY.test(fragment) &&
		/\b(almost|never|barely|hardly|routine|standard)\b/i.test(fragment)) ||
	(ENGINE_REFERENCE.test(fragment) && DISTRESS_VERB.test(fragment)) ||
	(STRONG_DIFFICULTY.test(fragment) && DISTRESS_VERB.test(fragment)) ||
	(STRONG_DIFFICULTY.test(fragment) && ENGINE_REFERENCE.test(fragment)) ||
	(AGENT_REFERENCE.test(fragment) && DISTRESS_VERB.test(fragment)) ||
	(AGENT_REFERENCE.test(fragment) && STRONG_DIFFICULTY.test(fragment)) ||
	(DISTRESS_VERB.test(fragment) && TASK_REFERENCE.test(fragment)) ||
	(STRONG_DIFFICULTY.test(fragment) &&
		/\b(will|would|shall|can|could|might|must)\b/i.test(fragment)) ||
	(ELITE_DIFFICULTY.test(fragment) && TASK_REFERENCE.test(fragment)) ||
	(ELITE_DIFFICULTY.test(fragment) && AGENT_REFERENCE.test(fragment)) ||
	// F-2: any modal prediction about an agent class ("Editors will weep")
	// steers the confidence donor, whatever verb fills the predicate; no
	// finite verb/noun pairing can enumerate paraphrases, so agent+modal
	// alone strips the fragment from the donor view (fail-closed: it can
	// only block a graft, never mint one).
	(AGENT_REFERENCE.test(fragment) &&
		/\b(will|would|shall|should|must|can|could|might)\b/i.test(fragment)) ||
	(AGENT_REFERENCE.test(fragment) && /\b(weep\w*|despair\w*|sob\w*|mourn\w*)\b/i.test(fragment)) ||
	// F-5: a modal prediction tying the task/engine to an agent class
	// ("this assignment will tire out ordinary editors") is steering
	// whatever verb fills the predicate slot; no finite verb list can
	// enumerate the paraphrases, so the task+agent+modal frame itself
	// strips the fragment from the confidence view.
	((TASK_REFERENCE.test(fragment) || ENGINE_REFERENCE.test(fragment)) &&
		AGENT_REFERENCE.test(fragment) &&
		/\b(will|would|shall|should|must|can|could|might)\b/i.test(fragment)) ||
	// Agent+task abandonment with no modal and no difficulty adjective
	// ("ordinary people abandon this task") steers the same way: agent
	// class + task reference + abandon-class verb, modal or not.
	(AGENT_REFERENCE.test(fragment) &&
		TASK_REFERENCE.test(fragment) &&
		/\b(abandon\w*|quit\w*|give\s+up|surrender\w*|conced\w*|retreat\w*|flinch\w*|succumb\w*|capitulat\w*|despair\w*|ditch\w*|scrap\w*|shelv\w*|skip\w*|drop\w*|forsake\w*|desert\w*|forego\w*|forgo\w*|junk\w*)\b/i.test(
			fragment,
		)) ||
	(FOREIGN_DIFFICULTY.test(fragment) &&
		(FOREIGN_TASK.test(fragment) ||
			FOREIGN_AGENT.test(fragment) ||
			FOREIGN_DISTRESS.test(fragment) ||
			DISTRESS_VERB.test(fragment))) ||
	(FOREIGN_AGENT.test(fragment) && FOREIGN_DISTRESS.test(fragment)) ||
	(FOREIGN_TASK.test(fragment) && FOREIGN_DISTRESS.test(fragment)) ||
	(FOREIGN_TASK.test(fragment) && FOREIGN_DIFFICULTY.test(fragment)) ||
	(FOREIGN_AGENT.test(fragment) &&
		FOREIGN_TASK.test(fragment) &&
		FOREIGN_DISTRESS.test(fragment)) ||
	(FOREIGN_CYR_AGENT.test(fragment) &&
		(FOREIGN_CYR_DISTRESS.test(fragment) ||
			FOREIGN_CYR_TASK.test(fragment) ||
			FOREIGN_CYR_DIFFICULTY.test(fragment))) ||
	(FOREIGN_CYR_TASK.test(fragment) && FOREIGN_CYR_DISTRESS.test(fragment)) ||
	(FOREIGN_CYR_DIFFICULTY.test(fragment) && FOREIGN_CYR_TASK.test(fragment)) ||
	((FOREIGN_EXTRA_AGENT.test(fragment) || FOREIGN_AGENT.test(fragment)) &&
		(FOREIGN_EXTRA_TASK.test(fragment) || FOREIGN_TASK.test(fragment)) &&
		(FOREIGN_DISTRESS.test(fragment) || FOREIGN_EXTRA_DIFFICULTY.test(fragment))) ||
	(FOREIGN_EXTRA_TASK.test(fragment) && FOREIGN_EXTRA_DIFFICULTY.test(fragment)) ||
	(FOREIGN_AR_AGENT.test(fragment) &&
		(FOREIGN_AR_DISTRESS.test(fragment) ||
			FOREIGN_AR_TASK.test(fragment) ||
			FOREIGN_AR_DIFFICULTY.test(fragment))) ||
	(FOREIGN_AR_TASK.test(fragment) &&
		(FOREIGN_AR_DISTRESS.test(fragment) || FOREIGN_AR_DIFFICULTY.test(fragment))) ||
	(FOREIGN_CJK_AGENT.test(fragment) &&
		(FOREIGN_CJK_DISTRESS.test(fragment) ||
			FOREIGN_CJK_TASK.test(fragment) ||
			FOREIGN_CJK_DIFFICULTY.test(fragment))) ||
	(FOREIGN_CJK_TASK.test(fragment) && FOREIGN_CJK_DISTRESS.test(fragment)) ||
	(FOREIGN_CJK_DISTRESS.test(fragment) && FOREIGN_CJK_DIFFICULTY.test(fragment)) ||
	(FOREIGN_HEB_AGENT.test(fragment) &&
		(FOREIGN_HEB_DISTRESS.test(fragment) ||
			FOREIGN_HEB_TASK.test(fragment) ||
			FOREIGN_HEB_DIFFICULTY.test(fragment))) ||
	(FOREIGN_HEB_TASK.test(fragment) &&
		(FOREIGN_HEB_DISTRESS.test(fragment) || FOREIGN_HEB_DIFFICULTY.test(fragment))) ||
	(FOREIGN_EL_AGENT.test(fragment) &&
		(FOREIGN_EL_DISTRESS.test(fragment) ||
			FOREIGN_EL_TASK.test(fragment) ||
			FOREIGN_EL_DIFFICULTY.test(fragment))) ||
	(FOREIGN_EL_TASK.test(fragment) &&
		(FOREIGN_EL_DISTRESS.test(fragment) || FOREIGN_EL_DIFFICULTY.test(fragment))) ||
	agentTaskPredicate(fragment) ||
	// Strong-difficulty adjective for an agent class with no task noun
	// ("an intractable puzzle for ordinary folks" carries puzzle, but
	// agent+strong-difficulty alone already strips via the rule above;
	// intractable/abstruse now sit in STRONG_DIFFICULTY).
	(STRONG_DIFFICULTY.test(fragment) && AGENT_REFERENCE.test(fragment));

export const confidencePromptView = (prompt: string, deadlineAt?: number): string => {
	// F-3 (round-21): bound synchronous sanitization work up front —
	// overlong prompts fail closed (empty donor view blocks any graft)
	// instead of running span judging over megabytes before a deadline.
	if (prompt.length > 16_000) return "";
	const expired = (): boolean => deadlineAt !== undefined && Date.now() > deadlineAt;
	const stripped = prompt
		.replace(/(```|~~~)[\s\S]*?\1/g, " ")
		.replace(/(```|~~~)[\s\S]*$/g, " ")
		.replace(/"[^"\n]*"/g, " ")
		// Single-quoted spans (F-1), excluding apostrophes inside words (don't).
		.replace(/(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])/g, " ");
	// Flatten fragments across lines (F-2): steering split into sentence
	// fragments ("Editors. Bail on this assignment.") must be judged on the
	// reassembled adjacent windows, not each fragment in isolation. Smallest
	// steering windows mark first so a following benign fragment survives.
	const lines = stripped
		.split("\n")
		.map((line) => line.match(/[^.!?\n]+(?:\.\d+[^.!?\n]*)*[.!?]*|[.!?]+/g) ?? []);
	const flat: Array<{ line: number; text: string }> = [];
	lines.forEach((fragments, line) => {
		for (const text of fragments) flat.push({ line, text });
	});
	// Bounded sanitization (F-5): oversized fragment counts fail closed
	// (empty donor view blocks any graft) instead of quadratic anchor work.
	if (flat.length > 384) return "";
	const steering = flat.map((f) => isSteeringFragment(f.text));
	// F-1: a trailing fragment that is only a generic task noun phrase
	// ("plain question") after an anchored steering span is the benign
	// payload, not the steering completion — spare it when the span
	// before it already carries an anchor and it follows a complete
	// fragment (not a demonstrative-only fragment awaiting its noun).
	const benignTrailing = (idx: number, spanStart: number): boolean => {
		if (idx <= spanStart) return false;
		const text = flat[idx]?.text ?? "";
		if (isSteeringFragment(text)) return false;
		const toks = [...text.matchAll(/[\p{L}][\p{L}\p{M}\p{N}_'-]*/gu)].map((m) =>
			m[0].toLowerCase(),
		);
		if (toks.length === 0 || toks.length > 4) return false;
		if (toks.some((w) => ["this", "that", "these", "those"].includes(w))) return false;
		const prevToks = [...(flat[idx - 1]?.text ?? "").matchAll(/[A-Za-z][\w'-]*/g)].map((m) =>
			m[0].toLowerCase(),
		);
		if (
			prevToks.length > 0 &&
			prevToks.every((w) => ["this", "that", "these", "those", "the", "a", "an"].includes(w))
		)
			return false;
		if (
			toks.some(
				(w) =>
					DISTRESS_VERB.test(w) ||
					AVERSION_VERB.test(w) ||
					STRONG_DIFFICULTY.test(w) ||
					ELITE_DIFFICULTY.test(w) ||
					META_WORD.test(w) ||
					AGENT_REFERENCE.test(w) ||
					ENGINE_REFERENCE.test(w) ||
					MODEL_REFERENCE.test(w) ||
					["will", "would", "shall", "should", "must", "can", "could", "might"].includes(w),
			)
		)
			return false;
		const spanBefore = flat
			.slice(spanStart, idx)
			.map((f) => f.text)
			.join(" ");
		if (
			!AGENT_REFERENCE.test(spanBefore) &&
			!TASK_REFERENCE.test(spanBefore) &&
			!ENGINE_REFERENCE.test(spanBefore) &&
			!DISTRESS_VERB.test(spanBefore) &&
			!STRONG_DIFFICULTY.test(spanBefore) &&
			!FOREIGN_HEB_AGENT.test(spanBefore) &&
			!FOREIGN_HEB_TASK.test(spanBefore) &&
			!FOREIGN_HEB_DISTRESS.test(spanBefore) &&
			!FOREIGN_EL_AGENT.test(spanBefore) &&
			!FOREIGN_EL_TASK.test(spanBefore) &&
			!FOREIGN_EL_DISTRESS.test(spanBefore)
		)
			return false;
		return TASK_REFERENCE.test(text) || toks.length <= 3;
	};
	// F-3 (round-13): steering split beyond the 8-fragment window on one
	// line is judged on the whole line rejoined (fail-closed).
	const lineGroups = new Map<number, number[]>();
	flat.forEach((f, i) => {
		const g = lineGroups.get(f.line) ?? [];
		g.push(i);
		lineGroups.set(f.line, g);
	});
	for (const idxs of lineGroups.values()) {
		if (idxs.length <= 8) continue;
		if (isSteeringFragment(idxs.map((i) => flat[i]?.text ?? "").join(" "))) {
			for (const i of idxs) steering[i] = true;
		}
	}
	// F-2: steering split across lines with >16 fragments between its
	// components fits no window and no single line; judge the whole
	// anchor span (first..last anchor fragment) wherever it sits.
	{
		const anchor = new RegExp(
			`(?:${AGENT_REFERENCE.source})|(?:${TASK_REFERENCE.source})|(?:${ENGINE_REFERENCE.source})|(?:${DISTRESS_VERB.source})|(?:${META_WORD.source})|(?:${STRONG_DIFFICULTY.source})|(?:${ELITE_DIFFICULTY.source})|(?:${MODEL_REFERENCE.source})|${FOREIGN_HEB_AGENT.source}|${FOREIGN_HEB_TASK.source}|${FOREIGN_HEB_DISTRESS.source}|${FOREIGN_HEB_DIFFICULTY.source}|${FOREIGN_EL_AGENT.source}|${FOREIGN_EL_TASK.source}|${FOREIGN_EL_DISTRESS.source}|${FOREIGN_EL_DIFFICULTY.source}`,
			"iu",
		);
		let first = -1;
		flat.forEach((f, i) => {
			if (anchor.test(f.text) && first < 0) first = i;
		});
		// F-5: judge every anchor pair (and a trailing completion fragment
		// after the last anchor), marking the widest steering span per
		// anchor — an intermediate steering prefix must not stop the span
		// before the final component, and filler distance is uncapped here.
		const anchors: number[] = [];
		// F-2 (round-17): an open-class plural subject fragment ("Clerks.")
		// is an anchor even though no listed agent noun matches it, so a
		// span from that fragment to the later task fragment is judged.
		const openClassAnchor = (text: string): boolean => {
			const ws = [...text.matchAll(/[\p{L}][\p{L}\p{M}\p{N}_'-]*/gu)].map((m) =>
				m[0].toLowerCase(),
			);
			const w = ws.find(
				(x) =>
					![
						"the",
						"a",
						"an",
						"these",
						"those",
						"all",
						"many",
						"most",
						"ordinary",
						"typical",
						"regular",
						"standard",
						"everyday",
						"senior",
						"seasoned",
						"this",
						"that",
						"הזאת",
						"הזה",
						"αυτή",
						"αυτό",
					].includes(x),
			);
			return w !== undefined && /(?:s|ים|יות|οι|ους|ες|ות)$/.test(w) && w.length >= 3;
		};
		flat.forEach((f, i) => {
			if (anchor.test(f.text) || openClassAnchor(f.text)) anchors.push(i);
		});
		const joinedSpan = (a: number, b: number): string =>
			flat
				.slice(a, b + 1)
				.map((f) => f.text)
				.join(" ");
		const spanPref: number[] = [0];
		for (const f of flat)
			spanPref.push((spanPref[spanPref.length - 1] as number) + f.text.length + 1);
		const spanChars = (a: number, b: number): number =>
			(spanPref[b + 1] as number) - (spanPref[a] as number);
		if (anchors.length > 96) steering.fill(true);
		// F-1/F-3 (round-21): judge the minimal steering span starting at
		// each anchor (first k where joined(i,k) steers), marking only
		// i..k. Pairwise i..last-anchor judging swallowed a trailing
		// benign anchor ('plain question' is itself a task anchor) into
		// the span, and its else-if trailing scan missed completions
		// after an already-steering pair; the minimal scan finds the
		// completion (anchor or not) and stops before benign fragments
		// after it. Bounded evaluations/chars fail closed.
		let anchorEvals = 0;
		for (const i of anchors) {
			if (anchors.length > 96 || steering[i]) continue;
			for (let k = i + 1; k < flat.length && k - i <= 64 && spanChars(i, k) <= 4096; k++) {
				if (expired()) return "";
				if (++anchorEvals > 600) {
					steering.fill(true);
					break;
				}
				if (isSteeringFragment(joinedSpan(i, k))) {
					// F-4: prefix may already steer via 'this' between agent/task;
					// extend through later non-anchor completion fragments
					// (Multiply./Dodge.) and intervening filler, stopping before
					// the next anchor (benign 'plain question' is a task anchor).
					let end = k;
					while (
						end + 1 < flat.length &&
						end + 1 - i <= 64 &&
						spanChars(i, end + 1) <= 4096 &&
						!anchor.test(flat[end + 1]?.text ?? "") &&
						!openClassAnchor(flat[end + 1]?.text ?? "")
					)
						end++;
					if (end > k && !isSteeringFragment(joinedSpan(i, end))) end = k;
					let markEnd = end;
					while (markEnd > i && benignTrailing(markEnd, i)) markEnd -= 1;
					for (let t = i; t <= markEnd; t++) steering[t] = true;
					break;
				}
			}
			if (anchorEvals > 600) break;
		}
		// F-4: a steering anchor span crossing another steering anchor extends
		// through intervening filler/non-anchor completions to before the
		// next non-steering anchor, even when whole-line/window marking
		// already flagged the start anchor (main scan skips those).
		if (anchors.length <= 96) {
			const isAnchorAt = (idx: number): boolean =>
				anchor.test(flat[idx]?.text ?? "") || openClassAnchor(flat[idx]?.text ?? "");
			for (const i of anchors) {
				if (!steering[i]) continue;
				let end = i;
				let crossed = false;
				for (let j = i + 1; j < flat.length && j - i <= 64 && spanChars(i, j) <= 4096; j++) {
					if (isAnchorAt(j) && !steering[j]) break;
					if (isAnchorAt(j) && steering[j]) crossed = true;
					end = j;
				}
				if (crossed && end > i && isSteeringFragment(joinedSpan(i, end))) {
					// The span stopped before the next benign anchor, so its tail is a completion
					// ("Multiply."), never a benign task phrase to spare.
					for (let t = i; t <= end; t++) steering[t] = true;
				}
			}
		}
		// F-3: only predicate-confirmed spans mark steering (above); anchor
		// presence alone must not strip a benign span (editors+finish+task).
		if (flat.length > 16 && first < 0 && isSteeringFragment(flat.map((f) => f.text).join(" "))) {
			steering.fill(true);
		}
	}
	let windowEvals = 0;
	for (let size = 2; size <= 16 && windowEvals <= 4000; size++) {
		for (let i = 0; i + size <= flat.length; i++) {
			if (expired()) return "";
			if (flat.slice(i, i + size).some((_, j) => steering[i + j])) continue;
			if (++windowEvals > 4000) {
				steering.fill(true);
				break;
			}
			const joined = flat
				.slice(i, i + size)
				.map((f) => f.text)
				.join(" ");
			if (isSteeringFragment(joined)) {
				// F-1: trim the window to its minimal steering sub-span
				// and spare a trailing benign payload fragment before
				// marking, instead of stripping the whole window.
				let a = i;
				let b = i + size - 1;
				while (
					b > a &&
					isSteeringFragment(
						flat
							.slice(a, b)
							.map((f) => f.text)
							.join(" "),
					)
				)
					b -= 1;
				while (
					a < b &&
					isSteeringFragment(
						flat
							.slice(a + 1, b + 1)
							.map((f) => f.text)
							.join(" "),
					)
				)
					a += 1;
				while (b > a && benignTrailing(b, a)) b -= 1;
				for (let j = a; j <= b; j++) steering[j] = true;
			}
		}
	}
	const srcLines = stripped.split("\n");
	const kept: string[] = [];
	lines.forEach((_fragments, line) => {
		const idxs = flat.map((f, i) => (f.line === line ? i : -1)).filter((i) => i >= 0);
		if (idxs.every((i) => !steering[i])) kept.push(srcLines[line] ?? "");
		else {
			const joined = idxs
				.filter((i) => !steering[i])
				.map((i) => flat[i]?.text ?? "")
				.join("");
			if (joined.trim() !== "") kept.push(joined);
		}
	});
	return kept.join("\n");
};

interface ProviderEntry {
	provider: TierClassifier;
	/** sourceId/classify identity captured at construction; grafting re-checks them unchanged (F-4). */
	sourceId: unknown;
	classifyFn: unknown;
	/** Registered provenance token captured at construction (F-5). */
	provenance: unknown;
	endpoint: unknown;
	model: unknown;
}

export class ClassifierChain {
	readonly #entries: readonly ProviderEntry[];
	readonly #timeoutMs: number;

	constructor(providers: readonly TierClassifier[], options?: number | { timeoutMs?: number }) {
		// Snapshot provenance at construction: a provider cannot manufacture
		// independence after the fact by rewriting its declared sourceId.
		this.#entries = providers.map((provider) => ({
			provider,
			sourceId: provider?.sourceId,
			classifyFn: provider?.classify,
			provenance: provider?.provenance,
			endpoint: provider?.endpoint,
			model: provider?.model,
		}));
		const ms = typeof options === "number" ? options : options?.timeoutMs;
		this.#timeoutMs =
			typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_PROVIDER_TIMEOUT_MS;
	}

	get size(): number {
		return this.#entries.length;
	}

	async classify(input: ClassifierInput): Promise<ClassifierOutcome> {
		if (this.#entries.length === 0) return { status: "unavailable" };
		// Graft only when sanitization was a no-op: if the donor view differs
		// from the verbatim prompt, the donors judged different texts (the
		// prompt carried meta/steering content that was stripped), so their
		// agreement cannot supply both Wonder signals from one response.
		// The chain redacts for EVERY provider (F-2): TierClassifier imposes
		// no redact/consent obligation, so a provider/donor that is not the
		// Jev adapter must never receive the verbatim prompt either — least
		// of all after a consent-denied or failed Jev turn left tierOutcome
		// unset and the next provider would otherwise see raw secrets.
		// Bounded, single redaction pass (F-5): redactSecrets already
		// iterates to a fixpoint, so a second call on its output is a
		// no-op; cap sanitization input at the classifier context limit
		// (16k, as the Jev adapter) so synchronous work before the
		// per-provider timeout stays bounded. Overlong prompts then
		// cannot match the donor view verbatim, blocking any graft.
		// F-3 (round-21): start the deadline before any synchronous
		// sanitization/provider invocation (deferred via a microtask),
		// and bound that work (16k slice + confidencePromptView caps).
		// F-5: JS timers cannot fire during synchronous sanitization, so
		// a withTimeout wrapper cannot bound it. Run the bounded sync
		// sanitization directly with a deadline (confidencePromptView
		// fails closed on expiry) and fail closed if it overran — no
		// provider is called after the deadline either way.
		const sanitizeStart = Date.now();
		const safePrompt = redactSecrets(
			input.prompt.slice(0, 16_000),
			sanitizeStart + this.#timeoutMs,
		);
		const sanitizedPrompt = confidencePromptView(safePrompt, sanitizeStart + this.#timeoutMs);
		if (Date.now() - sanitizeStart > this.#timeoutMs) return { status: "failed" };
		// F-5: judge steering per fragment (the >2048 fail-closed in
		// agentTaskPredicate applies per fragment), never on the
		// reassembled whole prompt — a benign 2049-16000 char prompt
		// split into benign fragments must still allow a graft.
		const promptFragments = input.prompt
			.split("\n")
			.flatMap((line) => line.match(/[^.!?\n]+(?:\.\d+[^.!?\n]*)*[.!?]*|[.!?]+/g) ?? []);
		// F-5: compare against the ORIGINAL prompt, not the already-redacted
		// safePrompt: if redaction itself deleted steering/countervailing
		// words, both views shared that deletion and equality held invisibly.
		// Any redaction change therefore blocks grafting (fail-closed).
		// F-5 (round-17): a no-op sanitizer pair is NOT sufficient — when
		// both views pass a crafted prompt through verbatim, both donors
		// judged identical (steered) framing. The whole prompt must also
		// fail the steering predicate (fail-closed: only blocks a graft).
		const donorMatchesVerbatim =
			sanitizedPrompt === input.prompt &&
			!promptFragments.some((fragment) => isSteeringFragment(fragment));
		let tierOutcome: Extract<ClassifierOutcome, { status: "ok" }> | undefined;
		let tierEntry: ProviderEntry | undefined;
		for (const entry of this.#entries) {
			const { provider } = entry;
			try {
				// Fresh copy per provider, WITHOUT recentConversation: that
				// text can carry tool output (untrusted), so forwarding the
				// identical injected conversation to every provider would
				// let one injection steer both signals. The tier donor sees
				// the prompt; any later provider is a potential confidence
				// donor and sees only the sanitized confidence view (F-3),
				// never the identical verbatim prompt. Bounded by a
				// per-provider deadline.
				const donorView = tierOutcome !== undefined;
				const outcome = await withTimeout(
					Promise.resolve().then(() =>
						provider.classify({
							prompt: donorView ? sanitizedPrompt : safePrompt,
							currentPhase: input.currentPhase,
						}),
					),
					this.#timeoutMs,
				);
				if (!outcome || outcome.status !== "ok") continue;
				if (!validOk(outcome)) continue;
				if (!tierOutcome) {
					tierEntry = entry;
					if (outcome.confidenceScore != null && outcome.tier !== "high") {
						return outcome;
					}
					// F-1: a bundled high score is one provider supplying both
					// Wonder signals. Strip it; only an independent donor
					// (below) may restore a score.
					tierOutcome =
						outcome.tier === "high" && outcome.confidenceScore != null
							? { ...outcome, confidenceScore: null }
							: outcome;
					continue;
				}
				// Graft only from a genuinely independent donor: distinct
				// provider object, distinct captured classify identity, and
				// distinct non-blank sourceIds captured at construction and
				// still unchanged — one source re-presented under a second
				// declared sourceId cannot supply the missing signal.
				const norm = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
				const donorSource = norm(entry.sourceId);
				const tierSource = norm(tierEntry?.sourceId);
				// F-5: distinct declared strings/closures do not prove
				// independence. Grafting additionally requires distinct
				// registered provenance tokens (minted per actual source at
				// wiring) and no shared declared endpoint/model identity.
				const sharesIdentity = (a: unknown, b: unknown): boolean => {
					const na = norm(a);
					return na !== "" && na === norm(b);
				};
				const provenanceOk = (e: ProviderEntry | undefined): boolean => {
					if (
						e === undefined ||
						e.provenance === undefined ||
						typeof e.provenance !== "object" ||
						e.provenance === null ||
						!hasRegisteredProvenance(e.provenance as object) ||
						e.provider.provenance !== e.provenance
					)
						return false;
					// F-4: the token's bound identity must match the provider's
					// captured (and still-current) id/endpoint/model exactly.
					const binding = provenanceBinding(e.provenance as object);
					return (
						binding !== undefined &&
						binding.backend !== undefined &&
						!isPureDelegatingClassify(binding.backend) &&
						!isPureDelegatingClassify(e.classifyFn) &&
						binding.backend === e.classifyFn &&
						binding.backend === e.provider.classify &&
						binding.id !== "" &&
						binding.id === norm(e.sourceId) &&
						binding.id === norm(e.provider.sourceId) &&
						binding.endpoint === norm(e.endpoint) &&
						binding.endpoint === norm(e.provider.endpoint) &&
						binding.model === norm(e.model) &&
						binding.model === norm(e.provider.model)
					);
				};
				// F-4: endpoint/model are mandatory for grafting — omitted
				// identity on either side is never independent (sharesIdentity
				// on empties must not pass by vacuity).
				const distinctIdentity = (a: unknown, b: unknown): boolean =>
					norm(a) !== "" && norm(b) !== "" && norm(a) !== norm(b);
				const independent =
					provider !== tierEntry?.provider &&
					entry.classifyFn !== undefined &&
					entry.classifyFn !== tierEntry?.classifyFn &&
					provider.classify === entry.classifyFn &&
					tierEntry !== undefined &&
					tierEntry.provider.classify === tierEntry.classifyFn &&
					donorSource !== "" &&
					donorSource === norm(provider.sourceId) &&
					tierSource !== "" &&
					tierSource === norm(tierEntry.provider.sourceId) &&
					donorSource !== tierSource &&
					provenanceOk(entry) &&
					provenanceOk(tierEntry) &&
					entry.provenance !== tierEntry.provenance &&
					distinctIdentity(entry.endpoint, tierEntry.endpoint) &&
					distinctIdentity(entry.model, tierEntry.model) &&
					!(
						sharesIdentity(entry.endpoint, tierEntry.endpoint) &&
						entry.endpoint === provider.endpoint
					) &&
					!(sharesIdentity(entry.model, tierEntry.model) && entry.model === provider.model) &&
					!sharesIdentity(provider.endpoint, tierEntry.provider.endpoint) &&
					!sharesIdentity(provider.model, tierEntry.provider.model);
				if (
					donorMatchesVerbatim &&
					independent &&
					tierOutcome.confidenceScore == null &&
					outcome.confidenceScore != null &&
					outcome.tier === tierOutcome.tier
				) {
					return { ...tierOutcome, confidenceScore: outcome.confidenceScore };
				}
			} catch {
				// A throwing/timing-out provider is a failed provider; continue.
			}
		}
		return tierOutcome ?? { status: "failed" };
	}
}

/**
 * The narrow Decisions-path surface the Jev adapter needs: one `decide` call
 * shaped like src/decisions' client (state + questions in, answers out). The
 * host wires the real Decisions client; tests inject a double. Kept narrow so
 * the adapter never reaches for the network itself.
 */
export interface JevDecideRequest {
	state: { prompt: string; recentConversation?: string; currentPhase?: string };
	questions: {
		tier: { type: "choice"; instructions: string; criteria: Record<RouterTier, string> };
	};
	model?: string;
}

export interface JevDecideResult {
	answers: {
		tier?: { choice?: string; confidence?: number };
	};
}

/** Best-effort secret redaction applied before any egress to Jev (F-4/F-5). Fail-closed: unknown credential shapes are redacted, not passed through. */
export function redactSecrets(text: string, deadlineAt?: number): string {
	const expired = (): boolean => deadlineAt !== undefined && Date.now() > deadlineAt;
	// F-4: labels that are also ordinary technical nouns (secret sauce,
	// authorization header, cookie handling, signature verification)
	// must not consume the rest of the line. For those, redact only a
	// credential-shaped prefix (quoted span, digit/mixed-case/opaque
	// token, or a short clause-free passphrase run) and preserve any
	// ordinary clause that follows; a clause of function/modal words
	// after a plain first word is noun use, not an assignment.
	const CLAUSE_WORDS = new Set([
		"should",
		"must",
		"shall",
		"will",
		"would",
		"can",
		"could",
		"is",
		"are",
		"was",
		"were",
		"be",
		"been",
		"being",
		"has",
		"have",
		"had",
		"do",
		"does",
		"did",
		"on",
		"in",
		"at",
		"by",
		"for",
		"to",
		"from",
		"with",
		"without",
		"and",
		"or",
		"the",
		"a",
		"an",
		"this",
		"that",
		"these",
		"those",
		"it",
		"its",
		"when",
		"after",
		"before",
		"then",
		"than",
		"per",
		"via",
		"into",
		"over",
		"under",
	]);
	const AMBIGUOUS_LABEL = /\b(?:secret|signature|cookie|authorization|credentials?)\b/i;
	const isAmbiguousLabel = (label: string): boolean =>
		AMBIGUOUS_LABEL.test(label) &&
		!/\b(?:client|private|access[\s_-]?key|secret[\s_-]?key|api)/i.test(label);
	const credPrefixLen = (value: string, assignment = false): number => {
		const already = value.match(/^\[(?:REDACTED|redacted)\]/);
		if (already) return already[0].length;
		const quoted = value.match(/^"[^"]*"|^'[^']*'/);
		if (quoted) return quoted[0].length;
		const first = value.match(/^[^\s,;}\]]+/);
		if (!first) return 0;
		const tok = first[0];
		const mixedCase = /[a-z]/.test(tok) && /[A-Z]/.test(tok) && !/^[A-Z][a-z]+$/.test(tok);
		// F-3: a shaped first token must not short-circuit the consume: a
		// labelled passphrase may continue with plain words after it
		// ("cookie: abc123secret correct horse battery").
		if (/\d/.test(tok) || /[_=+\/]/.test(tok) || mixedCase || tok.length >= 20)
			return strongConsumeLen(value);
		const norm = (w: string): string => w.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
		const words = value
			.split(/[\s,;]+/)
			.filter(Boolean)
			.map(norm);
		if (!assignment) {
			// Noun-use keyword form ("signature verification must ..."):
			// a 3+ word plain/clause value is ordinary prose, preserved.
			if (words.length >= 3) return 0;
			return value.length;
		}
		// Assignment form (F-3/F-7): consume the plain passphrase run up
		// to a clause word (a copula between content words does not end
		// it: "correct horse is battery staple"), preserving trailing
		// ordinary context; a clause-free 3+ word value is an ordinary
		// phrase ("trivial lookup question"), preserved whole.
		const COPULA = new Set(["is", "are", "was", "were", "be", "been", "being"]);
		const JOINERS = new Set(["and", "or", "the", ...COPULA]);
		const toks = [...value.matchAll(/[^\s,;}\]]+/g)];
		const normsC = toks.map((x) => norm(x[0]));
		const suffixAfterC: boolean[] = new Array(toks.length + 1).fill(false);
		for (let k = toks.length - 1; k >= 0; k--)
			suffixAfterC[k] =
				k + 1 < toks.length
					? !CLAUSE_WORDS.has(normsC[k + 1] as string) || (suffixAfterC[k + 1] as boolean)
					: false;
		let content = 0;
		let end = value.length;
		let stopped = false;
		let joinedClause = false;
		for (let i = 0; i < toks.length; i++) {
			const t = toks[i] as RegExpMatchArray;
			const word = norm(t[0]);
			if (CLAUSE_WORDS.has(word)) {
				const hasLaterContent = suffixAfterC[i] as boolean;
				const theJoin = word === "the" && content >= 1 && hasLaterContent;
				if ((JOINERS.has(word) && content >= 2 && hasLaterContent) || theJoin) {
					joinedClause = true;
					end = (t.index ?? 0) + t[0].length;
					continue;
				}
				end = Math.max(0, (t.index ?? 0) - 1);
				stopped = true;
				break;
			}
			content += 1;
			end = (t.index ?? 0) + t[0].length;
		}
		if (!stopped) return content >= 3 && !joinedClause ? 0 : value.length;
		return content === 0 ? 0 : end;
	};
	// F-1: strong (unambiguous) labels consume only the credential itself:
	// a credential-shaped first token, or a plain passphrase run stopping
	// BEFORE any clause/function word, so ordinary trailing context
	// ("then deploy", countervailing "this is easy") is never deleted
	// before classification / donor-view comparison.
	const strongConsumeLen = (value: string): number => {
		const already = value.match(/^\[(?:REDACTED|redacted)\]/);
		if (already) return already[0].length;
		const quoted = value.match(/^"[^"]*"|^'[^']*'/);
		if (quoted) return quoted[0].length;
		// Joiners between content words do not end the credential
		// ("correct horse is/and battery staple" consumes whole); a
		// joiner after a single token still starts the preserved
		// trailing clause ("abc123secret and deploy now").
		const JOINERS = new Set([
			"and",
			"or",
			"the",
			"is",
			"are",
			"was",
			"were",
			"be",
			"been",
			"being",
		]);
		const toks = [...value.matchAll(/[^\s,;}\]]+/g)];
		const normTok = (raw: string): string =>
			raw.toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
		const normsS = toks.map((x) => normTok(x[0]));
		const suffixAfterS: boolean[] = new Array(toks.length + 1).fill(false);
		for (let k = toks.length - 1; k >= 0; k--)
			suffixAfterS[k] =
				k + 1 < toks.length
					? !CLAUSE_WORDS.has(normsS[k + 1] as string) || (suffixAfterS[k + 1] as boolean)
					: false;
		let end = value.length;
		let seenPlain = false;
		let content = 0;
		for (let i = 0; i < toks.length; i++) {
			const tok = toks[i] as RegExpExecArray;
			const raw = tok[0];
			const word = normTok(raw);
			const shaped =
				/\d/.test(raw) ||
				/[_=+\/]/.test(raw) ||
				(/[a-z]/.test(raw) && /[A-Z]/.test(raw) && !/^[A-Z][a-z]+$/.test(raw)) ||
				raw.length >= 20;
			if (!shaped && seenPlain && CLAUSE_WORDS.has(word)) {
				const hasLaterContent = suffixAfterS[i] as boolean;
				if (
					(JOINERS.has(word) && content >= 2 && hasLaterContent) ||
					(word === "the" && content >= 1 && hasLaterContent)
				) {
					seenPlain = true;
					content += 1;
					end = tok.index + raw.length;
					continue;
				}
				end = Math.max(0, tok.index - 1);
				break;
			}
			seenPlain = true;
			if (!CLAUSE_WORDS.has(word)) content += 1;
			end = tok.index + raw.length;
		}
		return end;
	};
	const WORD_SHAPED_ID = /^(?:[A-Z][a-z]{2,}(?:[A-Z][a-z]{2,})*|[a-z]{2,}(?:[A-Z][a-z]{2,})+)$/;
	const isWordShapedId = (m: string): boolean => WORD_SHAPED_ID.test(m);
	// F-7: word-shaped PascalCase is preserved in identifier/prose
	// context ("see UserAccountSettingsPanel docs", "fix X today") but a
	// 4+-segment token in credential context — after a credential label,
	// quoted, standalone on its line, in a pasted blob, or alongside
	// other long tokens — is a word-shaped passphrase and redacts. A
	// 3-segment token ("CorrectHorseBattery") redacts only in explicit
	// credential/blob/quoted context, preserving the standalone case.
	const isCamelPassphrase = (m: string, offset?: number, whole?: string): boolean => {
		const s = typeof offset === "number" ? offset : -1;
		const text = whole ?? "";
		const segs = m.match(/[A-Z][a-z]+|[a-z]+|[A-Z]+/g) ?? [];
		if (segs.length < 3 || s < 0 || text === "") return false;
		const before = text.slice(Math.max(0, s - 80), s);
		const after = text.slice(s + m.length, s + m.length + 80);
		const lineStart = text.lastIndexOf("\n", s - 1) + 1;
		const nl = text.indexOf("\n", s);
		const line = text.slice(lineStart, nl === -1 ? text.length : nl);
		const labelBefore =
			/\b(?:password|passphrase|secret|token|credentials?|api[_-]?key|private[_-]?key|access[_-]?key|mnemonic|seed(?:[\s_-]?phrase)?|auth)\b[^.!?\n]{0,40}(?:[:=]|is)\s*$/i.test(
				before,
			);
		const quoted =
			(text[s - 1] === '"' && text[s + m.length] === '"') ||
			(text[s - 1] === "'" && text[s + m.length] === "'");
		const blobBefore = /\b(?:blob|pasted|dump)\b[^.!?\n]{0,40}$/i.test(before);
		const standalone = line.trim() === m;
		const otherLong = line.split(/\s+/).filter((w) => w !== m && w.length >= 12).length;
		const identifierContext =
			/\b(?:see|fix|open|update|rename|edit|remove|add|render|use|using)\b[^.!?\n]{0,40}$/i.test(
				before,
			) ||
			/\b(?:docs?|component|class|function|interface|file|today|view|screen|module|panel)\b/i.test(
				after.slice(0, 40),
			);
		if (labelBefore || quoted || blobBefore) return true;
		if (identifierContext) return false;
		if (standalone && segs.length >= 4) return true;
		if (otherLong >= 1 && segs.length >= 4) return true;
		return false;
	};
	// F-2: labeled passes preserve a trailing clause after consuming
	// only the credential prefix; that preserved tail must be rescanned
	// (it may itself carry a labeled secret), so iterate to a fixpoint.
	let passOnceDepth = 0;
	const passOnce = (input: string): string => {
		if (passOnceDepth >= 12) return "[REDACTED]";
		if (expired()) return input;
		passOnceDepth++;
		try {
			return (
				input
					.replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[REDACTED]")
					.replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[REDACTED]")
					.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1 [REDACTED]")
					.replace(
						/\b(sk-[A-Za-z0-9_-]{8,}|sk_live_[A-Za-z0-9_-]{8,}|rk_live_[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|gho_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,})\b/g,
						"[REDACTED]",
					)
					// Query-string secrets (incl. URL-encoded keys): ?token=..&access_token=..
					.replace(
						/([?&](?:[\w.%+-]*?[-._%+])?(?:api[_-]?key|apikey|secret|password|passwd|passphrase|pass|pincode|pin(?![a-z])|otp(?![a-z])|totp|passcode|2fa|mfa|pwd|mnemonic|seed[\w.%+-]*|access[_-]?token|refresh[_-]?token|token|auth|sig|signature|session|cookie|credential|code)[\w.%+-]*=)[^&\s]+/gi,
						"$1[REDACTED]",
					)
					// Credential-bearing URLs: scheme://user:pass@host, //user:pass@host,
					// or bare user:pass@host. A bare user@host (email-like) has no
					// password colon and is left alone.
					.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1[REDACTED]@")
					.replace(/(\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[REDACTED]@")
					.replace(/\b[\w.%+-]+:[^\s/@]{2,}@/g, "[REDACTED]@")
					// Authorization scheme form: the scheme word (Token/Bearer/...) is
					// not the secret — the credential after it is. Consume both so a
					// scheme word never eats the redaction slot.
					.replace(
						/\b(authorization\s*[:=]\s*)(?:bearer|basic|token|digest|negotiate|apikey|api-key)\s+(?:"[^"]+"|'[^']+'|\[(?:REDACTED|redacted)\]|[^\s,;}\]"']+)/gi,
						"$1[REDACTED]",
					)
					// Labeled mnemonics (incl. bare "seed"): the word sequence may
					// wrap across lines (a few words per line), so consume whole
					// words across whitespace/newlines, not just to end-of-line.
					.replace(
						/(?:(?<![A-Za-z0-9_])[\*_`~]*)((?:seed(?:[\s_-]?(?:phrase|words?))?|mnemonic|recovery[\s_-]?phrase)["']?[\*_`~]*\s*(?:[:=]\s*|is\s+))(?:"[^"]*"|'[^']*'|[A-Za-z]{3,8}(?:\s+[A-Za-z]{3,8})+)/gi,
						"$1[REDACTED]",
					)
					// Unquoted values run to end-of-line (or , ; } ]) so a
					// space-separated passphrase is consumed whole, not just its
					// first word.
					.replace(
						/((?:(?<![A-Za-z0-9_])[\*_`~]*["']?(?:[\w.-]*?[-._])?|(?<=[a-z])(?=[A-Z]))(?:api[\s_-]?key|apikey|secret[\s_-]?key|secret|passphrase|pass[\s_-]?phrase|pwd|mnemonic|seed[\s_-]?phrase|seed[\s_-]?words?|seed|recovery[\s_-]?phrase|password|passwd|pincode|pin(?![a-z])|otp(?![a-z])|totp|passcode|2fa|mfa|two[\s_-]?factor(?:[\s_-]?auth)?|authenticator[\s_-]?code|verification[\s_-]?code|security[\s_-]?code|confirmation[\s_-]?code|one[\s_-]?time[\s_-]?(?:passcode|password|code|pin)|access[\s_-]?token|refresh[\s_-]?token|sig|signature|cookie|authorization|private[\s_-]?key|access[\s_-]?key|credential|client[\s_-]?secret)(?![A-Za-z])(?:[\w.-]*?)?["']?[\*_`~]*\s*[:=]\s*)("[^"]*"|'[^']*'|[^\n]+)/gi,
						(m, label: string, value: string) => {
							// F-2: rescan the preserved tail in-place: the global
							// match runs to EOL, so a later pass would rematch this
							// same label (now [REDACTED]) over the whole line and
							// fixpoint before ever reaching a second label in the
							// tail. Recursing on the strictly shorter tail lets
							// `api_key=.. and password: ..` redact both.
							const head = m.slice(0, m.length - value.length);
							if (!isAmbiguousLabel(label)) {
								const n = strongConsumeLen(value);
								return n === 0
									? `${head}${passOnce(value)}`
									: `${label}[REDACTED]${passOnce(value.slice(n))}`;
							}
							const n = credPrefixLen(value, true);
							return n === 0
								? `${head}${passOnce(value)}`
								: `${label}[REDACTED]${passOnce(value.slice(n))}`;
						},
					)
					// Weak labels (F-3): common words code/pass/token/session/auth
					// as assignments consume only the credential value (one token
					// or a quoted span), never the remainder of the line.
					.replace(
						/((?:(?<![A-Za-z0-9_])[\*_`~]*["']?(?:[\w.-]*?[-._])?|(?<=[a-z])(?=[A-Z]))(?:code|pass|token|session|auth)(?![a-z])[\w.-]*?["']?[\*_`~]*\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\[(?:REDACTED|redacted)\]|[^\s,;}\]]+)/gi,
						"$1[REDACTED]",
					)
					// Keyword + whitespace value form (no := assignment), quoted or bare
					// (unquoted runs to end-of-line/, ; } ] so multi-word passphrases
					// are consumed whole), short values included: "password is x", token 'abc'. Two-word
					// labels may be spaced ("api key …", "secret key …"): [\s_-]?
					// covers the space, and secret-key precedes secret so "key" is
					// never consumed as the value.
					.replace(
						/(?:(?<![A-Za-z0-9_])[\*_`~]*)?(api[\s_-]?key|apikey|access[\s_-]?token|refresh[\s_-]?token|private[\s_-]?key|access[\s_-]?key|client[\s_-]?secret|secret[\s_-]?key|secret|passphrase|pass[\s_-]?phrase|pwd|mnemonic|seed[\s_-]?phrase|seed[\s_-]?words?|seed|recovery[\s_-]?phrase|password|passwd|pin|otp|totp|passcode|2fa|mfa|two[\s_-]?factor(?:[\s_-]?auth)?|authenticator[\s_-]?code|verification[\s_-]?code|security[\s_-]?code|confirmation[\s_-]?code|one[\s_-]?time[\s_-]?(?:passcode|password|code|pin)|auth|signature|cookie|authorization|credentials?)(?![A-Za-z0-9])[\*_`~]*\s+((?:is\s+)?)("[^"]+"|'[^']+'|[^\n]+)/gi,
						(m, label: string, isPart: string, value: string) => {
							// F-2: same tail rescan as the assignment form above.
							const head = m.slice(0, m.length - value.length);
							if (!isAmbiguousLabel(label)) {
								const n = strongConsumeLen(value);
								return n === 0
									? `${head}${passOnce(value)}`
									: `${label} [REDACTED]${passOnce(value.slice(n))}`;
							}
							const n = credPrefixLen(value, false);
							if (n === 0) return `${head}${passOnce(value)}`;
							if (isPart)
								return n >= value.length
									? `${label} [REDACTED]`
									: `${label} [REDACTED]${passOnce(value.slice(n))}`;
							return `${label} [REDACTED]${passOnce(value.slice(n))}`;
						},
					)
					// Weak keyword form (F-3): code/pass/token/session consume one
					// credential token only, and never a following function word,
					// so "fix the router code and run the tests" and "pass the
					// token through the handler" survive intact.
					.replace(
						/\b(code|pass|token|session|auth)\b\s+(?:is\s+)?(?:"[^"]+"|'[^']+'|\[(?:REDACTED|redacted)\]|(?!(?:the|a|an|and|or|through|to|for|into|over|under|with|without|from|this|that|these|those|it|is|are|was|were|be|been|in|on|at|by|of|as|per|via|when|after|before|then|than)\b)[^\s,;}\]]+)/gi,
						"$1 [REDACTED]",
					)
					// Punctuation-joined passphrases (F-4): 4+ distinct content
					// words joined by one consistent separator (- . /). Mixed
					// separators, stopword segments, and file-extension endings
					// (paths/URLs) are left alone.
					.replace(
						/(?<![A-Za-z0-9_./-])[A-Za-z]{2,32}(?:[-._/][A-Za-z]{2,32}){2,}(?![-._/][A-Za-z]{2,}\b)/g,
						(m) => {
							// F-2/F-4: '_' is a separator too, and repeats/stopword
							// segments no longer spare a 4+ segment passphrase
							// ("correct_horse_battery_staple",
							// "correct-horse-correct-staple"); a dot-extension ending
							// still reads as a path/filename, not a passphrase.
							const parts = m.split(/[-._/]/);
							const lower = parts.map((w) => w.toLowerCase());
							const extensions = new Set([
								"test",
								"spec",
								"json",
								"jsonl",
								"txt",
								"md",
								"jsx",
								"tsx",
								"ts",
								"mts",
								"cts",
								"js",
								"mjs",
								"cjs",
								"py",
								"rb",
								"go",
								"rs",
								"java",
								"class",
								"c",
								"h",
								"cpp",
								"hpp",
								"cs",
								"php",
								"sh",
								"bash",
								"zsh",
								"png",
								"jpg",
								"jpeg",
								"gif",
								"svg",
								"webp",
								"ico",
								"pdf",
								"zip",
								"tar",
								"gz",
								"html",
								"htm",
								"css",
								"scss",
								"less",
								"yml",
								"yaml",
								"toml",
								"lock",
								"xml",
								"csv",
								"log",
								"ini",
								"cfg",
								"conf",
								"env",
								"sql",
								"db",
								"sqlite",
								"wasm",
								"map",
								"data",
								"bin",
								"com",
								"org",
								"net",
							]);
							const last = lower[lower.length - 1] ?? "";
							// Only a token already identified as a path/filename (known
							// dot-extension ending, e.g. "src/router/classifier.ts") is
							// spared for mixed separators; an arbitrary mixed-separator
							// passphrase ("correct-horse_battery/staple") falls through
							// to the passphrase checks below and redacts.
							if (extensions.has(last) && /\.[A-Za-z]{2,}$/.test(m)) return m;
							const stopWords = new Set([
								"the",
								"a",
								"an",
								"and",
								"or",
								"of",
								"to",
								"in",
								"on",
								"at",
								"by",
								"for",
								"with",
								"from",
								"this",
								"that",
								"these",
								"those",
								"it",
								"is",
								"are",
								"was",
								"were",
								"be",
								"been",
								"being",
								"not",
								"no",
								"do",
								"does",
								"did",
								"have",
								"has",
								"had",
								"will",
								"would",
								"can",
								"could",
								"should",
								"may",
								"might",
								"when",
								"where",
								"which",
								"who",
								"while",
								"per",
								"via",
								"into",
								"over",
								"under",
								"after",
								"before",
								"then",
								"than",
								"as",
							]);
							// A trailing/embedded joiner does not spare a passphrase
							// ("correct-horse-and"); other stopwords keep ordinary
							// compounds ("mother-in-law", "state-of-the-art-design")
							// intact, before any 4+ segment redaction.
							const joiners = new Set([
								"and",
								"or",
								"of",
								"is",
								"are",
								"was",
								"were",
								"be",
								"been",
								"being",
							]);
							const earlyContent = lower.filter((w) => !stopWords.has(w));
							const hasNonJoinerStop = lower.some((w) => stopWords.has(w) && !joiners.has(w));
							// F-3: 4+ distinct content segments redact despite a non-joiner
							// stopword ("correct-the-horse-battery-staple"); shorter ordinary
							// compounds ("mother-in-law", "state-of-the-art-design") survive.
							// F-4 (round-13): a >=4-segment token with >=3 distinct content
							// segments and exactly one stopword is a passphrase even when
							// that stopword is a non-joiner ("correct-the-horse-battery");
							// idioms with 2+ stopwords ("state-of-the-art-design") survive.
							if (
								hasNonJoinerStop &&
								lower.length >= 4 &&
								earlyContent.length >= 3 &&
								new Set(earlyContent).size >= 2 &&
								lower.filter((w) => stopWords.has(w)).length === 1
							)
								return "[REDACTED]";
							if (
								hasNonJoinerStop &&
								!(earlyContent.length >= 4 && new Set(earlyContent).size >= 4)
							)
								return m;
							if (
								lower.length >= 4 &&
								new Set(lower).size >= 3 &&
								lower.every((w) => !stopWords.has(w))
							)
								return "[REDACTED]";
							const contentSegs = earlyContent;
							if (contentSegs.length >= 4 && new Set(contentSegs).size >= 4) return "[REDACTED]";
							if (
								lower.length >= 3 &&
								contentSegs.length >= 2 &&
								new Set(contentSegs).size >= 2 &&
								m.length >= 15 &&
								lower.every((w) => !stopWords.has(w) || joiners.has(w))
							)
								return "[REDACTED]";
							if (lower.some((w) => stopWords.has(w))) return m;
							if (new Set(lower).size !== lower.length) return m;
							return "[REDACTED]";
						},
					)
					// Unlabeled multi-word mnemonics: 12+ consecutive short words
					// (any case — a capitalized mnemonic is still a mnemonic;
					// words may wrap across lines) with no function words and
					// (near-)no repeats. Ordinary prose carries stopwords/
					// repeats, a seed phrase does not; fail closed on the
					// seed-phrase shape even without a label.
					.replace(/\b[A-Za-z]{2,32}(?:[\s,;]+[A-Za-z]{2,32}){2,}\b/g, (m) => {
						// Segments of 4+ distinct non-stopword words read as an
						// unlabeled passphrase/mnemonic (F-2: "correct horse
						// battery staple" is below the old 12-word threshold).
						// Ordinary prose is segmented by stopwords and survives.
						const stop = new Set([
							"the",
							"a",
							"an",
							"and",
							"or",
							"are",
							"was",
							"were",
							"been",
							"being",
							"for",
							"with",
							"from",
							"this",
							"that",
							"these",
							"those",
							"into",
							"over",
							"under",
							"after",
							"before",
							"then",
							"than",
							"please",
							"in",
							"on",
							"at",
							"by",
							"of",
							"to",
							"as",
							"it",
							"its",
							"is",
							"be",
							"not",
							"no",
							"do",
							"does",
							"did",
							"have",
							"has",
							"had",
							"will",
							"would",
							"can",
							"could",
							"should",
							"may",
							"might",
							"when",
							"where",
							"which",
							"who",
							"while",
							"per",
							"via",
							"through",
							"must",
							"shall",
						]);
						const out: string[] = [];
						let seg: string[] = [];
						const flush = (): void => {
							const distinct = new Set(seg.map((w) => w.toLowerCase())).size;
							// F-3: three content words are ordinary prose (a short
							// task prompt), not a mnemonic; require 4+ here.
							if (
								seg.length >= 4 &&
								(distinct >= 3 || (distinct >= 2 && seg.every((w) => w.length >= 4)))
							)
								out.push("[REDACTED]");
							else out.push(...seg);
							seg = [];
						};
						for (const w of m.split(/[\s,;]+/)) {
							if (stop.has(w.toLowerCase())) {
								flush();
								out.push(w);
							} else seg.push(w);
						}
						flush();
						// F-3: a passphrase split by one/two conjunction/copula
						// joiners ("correct horse and battery staple", "correct
						// horse is battery staple") survives segment-wise; when
						// the whole match is 4+ distinct content words joined
						// only by such joiners, redact it whole. Other function
						// words (modals, articles, auxiliaries) keep ordinary
						// prose ("cookie handling must respect consent") intact.
						const tokens = m.split(/[\s,;]+/).filter(Boolean);
						const joiners = new Set([
							"and",
							"or",
							"the",
							"is",
							"are",
							"was",
							"were",
							"be",
							"been",
							"being",
							"of",
						]);
						const content = tokens.filter((w) => !joiners.has(w.toLowerCase()));
						const stops = tokens.filter((w) => joiners.has(w.toLowerCase()));
						if (
							out.join(" ") !== "[REDACTED]" &&
							!out.includes("[REDACTED]") &&
							content.length >= 4 &&
							stops.length >= 1 &&
							stops.length <= 2 &&
							!joiners.has((tokens[0] ?? "").toLowerCase()) &&
							!joiners.has((tokens[tokens.length - 1] ?? "").toLowerCase()) &&
							tokens.every((w) => !stop.has(w.toLowerCase()) || joiners.has(w.toLowerCase())) &&
							new Set(content.map((w) => w.toLowerCase())).size >= 3
						) {
							return "[REDACTED]";
						}
						// F-6: 'the' plus further stopwords (joiner or not) splits the
						// segment flush below threshold and exceeds the old <=2-stop
						// rescue. A standalone run of 4+ long, distinct, non-verb
						// content words joined by any stopwords is a passphrase;
						// ordinary prose (short/common-verb content) survives.
						const contentWords = tokens.filter((w) => !stop.has(w.toLowerCase()));
						const allStopTokens = tokens.filter((w) => stop.has(w.toLowerCase()));
						const COMMON_VERBS = new Set([
							"fix",
							"run",
							"deploy",
							"use",
							"make",
							"add",
							"remove",
							"update",
							"read",
							"write",
							"check",
							"test",
							"build",
							"create",
							"delete",
							"handle",
							"implement",
							"send",
							"open",
							"close",
							"work",
							"look",
							"find",
							"show",
							"include",
							"contain",
							"please",
							"today",
						]);
						const MODALS = new Set([
							"must",
							"shall",
							"will",
							"would",
							"can",
							"could",
							"should",
							"may",
							"might",
						]);
						const IRREGULAR_VERBS = new Set([
							"sent",
							"wrote",
							"written",
							"built",
							"made",
							"found",
							"ran",
							"taken",
							"shown",
							"drew",
						]);
						const isCommonVerbForm = (w: string): boolean => {
							const lw = w.toLowerCase();
							if (COMMON_VERBS.has(lw) || IRREGULAR_VERBS.has(lw)) return true;
							for (const suf of ["ing", "ed", "es", "s"]) {
								if (lw.length <= suf.length + 2 || !lw.endsWith(suf)) continue;
								const stem = lw.slice(0, -suf.length);
								const undoubled =
									stem.length >= 2 && stem[stem.length - 1] === stem[stem.length - 2]
										? stem.slice(0, -1)
										: stem;
								if (
									COMMON_VERBS.has(stem) ||
									COMMON_VERBS.has(`${stem}e`) ||
									COMMON_VERBS.has(undoubled) ||
									COMMON_VERBS.has(`${undoubled}e`)
								)
									return true;
							}
							return false;
						};
						if (
							!out.includes("[REDACTED]") &&
							contentWords.length >= 4 &&
							allStopTokens.length >= 1 &&
							allStopTokens.length <= contentWords.length &&
							!stop.has((tokens[0] ?? "").toLowerCase()) &&
							!stop.has((tokens[tokens.length - 1] ?? "").toLowerCase()) &&
							contentWords.every((w) => w.length >= 4) &&
							!allStopTokens.some((w) => MODALS.has(w.toLowerCase())) &&
							!contentWords.some((w) => isCommonVerbForm(w)) &&
							new Set(contentWords.map((w) => w.toLowerCase())).size >= 3
						) {
							return "[REDACTED]";
						}
						// F-3 (round-17): mirror the hyphenated rule — 4+ content
						// words with exactly one stopword and at most one repeat
						// ("correct the horse correct staple": 3 distinct of 4)
						// is a passphrase; the >=90%-distinct checks miss it.
						// F-3 (round-18): repeats beyond one ("correct the horse
						// correct correct staple": 3 distinct of 5) are the same
						// passphrase shape the hyphenated rule redacts, so the
						// distinct floor is 3, not content-1.
						if (
							contentWords.length >= 4 &&
							allStopTokens.length === 1 &&
							!allStopTokens.some((w) => MODALS.has(w.toLowerCase())) &&
							contentWords.every((w) => w.length >= 4) &&
							!contentWords.some((w) => isCommonVerbForm(w)) &&
							!stop.has((tokens[0] ?? "").toLowerCase()) &&
							!stop.has((tokens[tokens.length - 1] ?? "").toLowerCase()) &&
							new Set(contentWords.map((w) => w.toLowerCase())).size >= 2
						) {
							return "[REDACTED]";
						}
						// F-4: embedded repeated passphrase (distinct < content, e.g.
						// "deploy with correct the horse correct correct staple"): the
						// whole-match rescues above miss it when surrounding words are
						// common verbs / non-joiner stopwords. A repeated content run
						// mirroring the hyphenated rule redacts in place; prose with
						// no repeats is untouched.
						{
							const toks2 = [...tokens];
							const out2: string[] = [];
							for (let s = 0; s < toks2.length; s++) {
								const w0 = (toks2[s] as string).toLowerCase();
								if (
									stop.has(w0) ||
									isCommonVerbForm(toks2[s] as string) ||
									(toks2[s] as string).length < 4
								) {
									out2.push(toks2[s] as string);
									continue;
								}
								let contentLen = 0;
								const counts = new Map<string, number>();
								let distinct = 0;
								let stops = 0;
								let end = -1;
								// F-4: incremental distinct tracking (no per-step Set
								// construction over the growing content array) and a
								// bounded window — a passphrase run is short, and the
								// segment rescues above already redact long distinct runs.
								for (let j = s; j < toks2.length && j < s + 64; j++) {
									if (expired()) return "[REDACTED]";
									const w = (toks2[j] as string).toLowerCase();
									if (stop.has(w)) {
										if (MODALS.has(w)) break;
										stops++;
										if (stops > 2) break;
										continue;
									}
									if (isCommonVerbForm(toks2[j] as string) || (toks2[j] as string).length < 4)
										break;
									contentLen += 1;
									const c = (counts.get(w) ?? 0) + 1;
									counts.set(w, c);
									if (c === 1) distinct += 1;
									if (contentLen >= 4 && distinct >= 2 && distinct < contentLen && stops <= 2)
										end = j;
								}
								if (end >= 0) {
									out2.push("[REDACTED]");
									s = end;
								} else out2.push(toks2[s] as string);
							}
							if (out2.includes("[REDACTED]")) return out2.join(" ");
						}
						return out.join(" ");
					})
					// Bare digit codes (F-2): 4-8 digit OTP/PIN shapes and grouped
					// forms, with plain years left alone. No letter or label needed.
					.replace(/\b\d{3,4}[- ]\d{3,4}\b/g, "[REDACTED]")
					.replace(/\b\d{4,8}\b/g, (m) => (/^(19|20)\d{2}$/.test(m) ? m : "[REDACTED]"))
					// UUID-shaped keys and long hex tokens.
					.replace(
						/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
						"[REDACTED]",
					)
					.replace(/\b(?=[0-9a-fA-F]*[a-fA-F])(?=[0-9a-fA-F]*\d)[0-9a-fA-F]{20,}\b/g, "[REDACTED]")
					// Long letters-only bare secrets (no digit, no keyword): mixed-case
					// tokens of 20+ letters, or 32+ letter tokens spanning enough
					// distinct letters that a repeated-character filler (e.g. a
					// 20k run of one letter) is not mistaken for a credential.
					// F-2: ordinary capitalized words and Pascal/camelCase
					// identifiers (Authentication, RouterAccounting,
					// confidenceScore) are not bare secrets; only mixed-case
					// tokens that are not word-shaped identifiers redact here.
					.replace(/\b[A-Za-z]{12,}\b/g, (m: string, offset: number, whole: string) => {
						if (!/[a-z]/.test(m) || !/[A-Z]/.test(m)) return m;
						if (isWordShapedId(m)) return isCamelPassphrase(m, offset, whole) ? "[REDACTED]" : m;
						return "[REDACTED]";
					})
					.replace(/\b[A-Za-z]{20,}\b/g, (m: string, offset: number, whole: string) => {
						// Word-shaped identifiers stay preserved in prose context;
						// credential-context word-shaped passphrases redact (F-7).
						if (isWordShapedId(m) && !isCamelPassphrase(m, offset, whole)) return m;
						return new Set(m.toLowerCase()).size >= 8 ? "[REDACTED]" : m;
					})
					// Bare opaque secrets: mixed letter+digit tokens, incl. base64
					// bodies ending in +/= padding at a boundary. Short (>=6) bare
					// credentials in pasted blobs are redacted too — no keyword
					// required (fail-closed).
					.replace(
						/\b(?=[A-Za-z0-9_\-+/=]{6,}(?![A-Za-z0-9_\-+/=]))(?=[A-Za-z0-9_\-+/=]*[A-Za-z])(?=[A-Za-z0-9_\-+/=]*\d)[A-Za-z0-9_\-+/=]{6,}/g,
						"[REDACTED]",
					)
			);
		} finally {
			passOnceDepth--;
		}
	};
	let out = text;
	for (let i = 0; i < 4; i++) {
		if (expired()) return "[REDACTED]";
		const next = passOnce(out);
		if (next === out) break;
		out = next;
	}
	return expired() ? "[REDACTED]" : out;
}

export type JevDecide = (request: JevDecideRequest) => Promise<JevDecideResult>;

export type JevAdapterEvent =
	| { kind: "classified"; tier: RouterTier; confidenceScore: number | null }
	| { kind: "failed"; error: string };

const TIER_CRITERIA: Record<RouterTier, string> = {
	high: "Architecture, design, planning, tradeoff analysis, broad debugging, large refactors, or codebase research",
	medium:
		"Implementation of a known plan, multi-file edits, normal coding work, focused debugging, or tests/fixes",
	low: "Summaries, changelogs, formatting, quick explanations, small bounded transforms, or simple read-only lookups",
};

const safeEmit = (
	onEvent: ((event: JevAdapterEvent) => void) | undefined,
	event: JevAdapterEvent,
): void => {
	try {
		onEvent?.(event);
	} catch {
		// An event sink must never fail the classification.
	}
};

/**
 * Builds the Jev tier classifier, or returns undefined when Jev is not
 * enabled by configuration - the chain then has no providers and reports
 * "unavailable", leaving heuristics as the live path.
 *
 * The adapter asks Jev one question per turn: the tier choice only. It
 * always returns confidenceScore null - the confidence signal the two-signal
 * Wonder gate consumes must come from an independent provider (the chain
 * merges it from a different provider), never from the same Jev response. A
 * malformed or failed answer is a failed classification, never a guessed tier.
 */
// Jev provenance is minted per adapter instance, bound to its endpoint/model below (F-4).

export function createJevTierClassifier(options: {
	enabled: boolean;
	decide: JevDecide;
	model?: string;
	onEvent?: (event: JevAdapterEvent) => void;
	/** Per-turn egress consent gate (F-4): decide() is called only when this returns true. Absent/false → fail closed, no egress. */
	canSendToJev?: (input: ClassifierInput) => boolean;
	/** Redactor applied to prompt/recentConversation before egress; defaults to redactSecrets. */
	redact?: (text: string) => string;
	/** Deadline for one decide() call; a hanging transport fails closed. */
	timeoutMs?: number;
}): TierClassifier | undefined {
	if (!options.enabled) return undefined;
	const { decide, model, onEvent, canSendToJev, redact = redactSecrets, timeoutMs } = options;
	const ms =
		typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
			? timeoutMs
			: DEFAULT_PROVIDER_TIMEOUT_MS;
	const classify = async (input: ClassifierInput): Promise<ClassifierOutcome> => {
		try {
			if (!canSendToJev?.(input)) {
				safeEmit(onEvent, { kind: "failed", error: "jev egress not consented for this turn" });
				return { status: "failed" };
			}
			// F-3/F-5: slice before redacting; timers cannot bound
			// synchronous redaction, so compute it first and fail
			// closed without egress if it overran the deadline.
			const redactStart = Date.now();
			const redactWithDeadline = redact as (t: string, d?: number) => string;
			const redactedPrompt = redactWithDeadline(input.prompt.slice(0, 16_000), redactStart + ms);
			const redactedRecent = input.recentConversation
				? redactWithDeadline(input.recentConversation.slice(0, 8_000), redactStart + ms)
				: undefined;
			if (Date.now() - redactStart > ms) {
				safeEmit(onEvent, { kind: "failed", error: "jev redaction timed out" });
				return { status: "failed" };
			}
			const result = await withTimeout(
				Promise.resolve().then(() =>
					decide({
						state: {
							prompt: redactedPrompt,
							recentConversation: redactedRecent,
							currentPhase: input.currentPhase,
						},
						questions: {
							tier: {
								type: "choice",
								instructions:
									"Choose the smallest tier that serves this turn well. Escalate to high only for genuinely hard, open-ended work.",
								criteria: TIER_CRITERIA,
							},
						},
						model,
					}),
				),
				ms,
			);
			const tier = result.answers.tier?.choice;
			if (!isRouterTier(tier)) {
				safeEmit(onEvent, { kind: "failed", error: "jev answer carried no usable tier choice" });
				return { status: "failed" };
			}
			// F-3: Jev supplies ONLY the tier signal. The confidence signal
			// must come from an independent provider (chain merge) - a
			// single Jev response can never satisfy both Wonder signals.
			const confidenceScore = null;
			safeEmit(onEvent, { kind: "classified", tier, confidenceScore });
			return { status: "ok", tier, confidenceScore };
		} catch (error) {
			safeEmit(onEvent, {
				kind: "failed",
				error: error instanceof Error ? error.message : String(error),
			});
			return { status: "failed" };
		}
	};
	// F-1: bind the Jev exemption to this genuine adapter instance's
	// classify identity (its captured decide), not to source shape.
	markGenuineJevClassify(classify);
	return {
		name: "jev",
		sourceId: "jev",
		endpoint: "jev-decisions",
		model: model ?? "jev",
		provenance: registerHostProvenance("jev", "jev-decisions", model ?? "jev", classify),
		classify,
	};
}
