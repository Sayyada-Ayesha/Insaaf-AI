/**
 * F12: Insaaf AI Legal Agent — legal Q&A + app self-knowledge + deep links.
 *
 * Two-layer design (never hallucinate):
 *  1. LOCAL RULE-BASED LAYER (offline-capable): directory intents are answered
 *     with REAL records from the verified local directory (lawyers / legal-aid
 *     organizations / emergency contacts), app-usage intents are answered with
 *     descriptions from the app route registry (src/config/appRoutes.ts) and
 *     rendered as navigation chips. No URLs are invented — only registry ids.
 *  2. SERVER AI LAYER (legal questions): POST /api/ai/agent grounds the
 *     answer in the verified RAG corpus and returns optional action ids that
 *     are validated against the same route manifest on the server.
 */
import { useState, useRef, useEffect } from "react";
import { motion } from "motion/react";
import { Bot, Send, Loader2, Sparkles, MapPin, Scale, Phone, ExternalLink, Building2, ShieldCheck, Navigation, Briefcase, BookOpen, ClipboardList, AlertCircle, CheckCircle2, Download } from "lucide-react";
import { MarkdownBody } from "./MarkdownBody";
import { askLegalAgent, describeApiFailure, type AgentSource } from "../services/aiRuntime";
import { FirestoreService } from "../services/firestoreService";
import { findCityInText, searchLawyerCards, searchOrgCards, searchEmergencyCards, type DirectoryCard } from "../lib/directorySearch";
import { APP_ROUTES, getRoute, type AppRoute } from "../config/appRoutes";
import { getLibrarySectionId } from "../config/ragDomainMap";
import { getCurrentLanguage, useLanguageVersion } from "../lib/i18n";
import { evidenceBadge } from "../lib/answerEvidence";
import { provisionLabel } from "../lib/sourceLabel";
import type { EvidenceVerdict } from "../services/storage";
import { useSettings } from "../lib/settings";
import {
  CASE_INTAKE_FIELDS, INTAKE_STEPS, fieldLabel, fieldStep, intakeToAgentContext, intakeQuery,
  outstandingFieldKeys, buildCaseBrief, caseBriefToText, saveCaseIntake, loadCaseIntake,
  clearCaseIntake, type CaseBriefSection, type CaseIntakeData
} from "../lib/caseIntake";
import { copyTextToClipboard } from "../lib/clipboard";
import { cn } from "./Layout";

type AgentMsg =
  | { role: 'user'; text: string }
  | { role: 'agent'; text: string; actions?: AppRoute[]; sources?: AgentSource[]; isOffline?: boolean; evidenceVerdict?: EvidenceVerdict; cards?: DirectoryCard[]; brief?: CaseBriefSection[]; disclaimer?: string };

const SUGGESTIONS = [
  { en: "FIR not registered — what can I do?", roman: "FIR darj nahi ho rahi, kya karun?", ur: "ایف آئی آر درج نہ ہو تو کیا کروں؟" },
  { en: "University refusing fee refund?", roman: "University fee wapas nahi kar rahi?", ur: "یونیورسٹی فیس واپس نہ کرے تو کیا کروں؟" },
  { en: "Find a criminal lawyer in Lahore", roman: "Lahore mein criminal vakeel dhounden", ur: "لاہور میں فوجداری وکیل تلاش کریں" },
  { en: "I need free legal aid", roman: "Mujhe muft qanooni madad chahiye", ur: "مجھے مفت قانونی مدد چاہیے" }
];

const GREETING_EN = "Assalam-o-Alaikum! I am your **Insaaf AI Legal Assistant**.\n\nAsk me about Pakistani laws, student rights, FIRs, property, family law, or follow-up questions. I can also connect you with verified lawyers, legal aid organizations, and emergency helplines.";
const GREETING_ROMAN = "Assalam-o-Alaikum! Main aap ka **Insaaf AI Qanooni Madadgar** hoon.\n\nMujh se Pakistani qanoon, student rights, FIR, jaidad, khandani masail, ya follow-up sawalat poochein. Main verified vakeel directory, muft legal aid, aur emergency helplines mein bhi madad kar sakta hoon.";
const GREETING_UR = "السلام علیکم! میں آپ کا **انصاف اے آئی قانونی معاون** ہوں۔\n\nمجھ سے پاکستانی قوانین، طلبہ کے حقوق، ایف آئی آر، جائیداد، خاندانی معاملات یا مزید سوالات پوچھیں۔ میں تصدیق شدہ وکلاء، مفت قانونی امداد اور ہنگامی ہیلپ لائنز کی تلاش میں بھی مدد کر سکتا ہوں۔";

/** Explicit UI-navigation intents only — never hijack legal questions. */
const ROUTE_RULES: [RegExp, string][] = [
  [/\b(?:where is|open|go to|show me|take me to|kahan hai|kholo|kholen)\b[\s\S]{0,25}?\b(?:library|law guide|qanoon khana)\b/i, 'library'],
  [/\b(?:where is|open|go to|show me|take me to|kahan hai|kholo|kholen)\b[\s\S]{0,25}?\b(?:draft(?:er|ing)?|document creator)\b/i, 'draft'],
  [/\b(?:where is|open|go to|show me|take me to|kahan hai|kholo|kholen)\b[\s\S]{0,25}?\b(?:document assistant|analy[sz]er|docintel)\b/i, 'analyze'],
  [/\b(?:where is|open|go to|show me|take me to|kahan hai|kholo|kholen)\b[\s\S]{0,25}?\b(?:settings|theme|dark mode)\b/i, 'settings'],
  [/\b(?:where is|open|go to|show me|take me to|kahan hai|kholo|kholen)\b[\s\S]{0,25}?\b(?:voice agent|voice mode)\b/i, 'voice'],
  [/\b(?:where is|open|go to|show me|take me to|kahan hai|kholo|kholen)\b[\s\S]{0,25}?\b(?:vault|saved chats|saved documents)\b/i, 'vault'],
];

export default function AgentSection({ onNavigate, onOpenLibrary, embedded = false }: { onNavigate: (route: AppRoute) => void; onOpenLibrary?: (sectionId: string) => void; embedded?: boolean }) {
  const currentLang = getCurrentLanguage();
  const rom = currentLang === 'roman_urdu';
  const isUr = currentLang === 'ur';
  const showSources = useSettings().showSourceDetails;
  useLanguageVersion(); // re-render when the system language changes

  const greetingFor = () => (isUr ? GREETING_UR : rom ? GREETING_ROMAN : GREETING_EN);

  const [messages, setMessages] = useState<AgentMsg[]>(() => [
    { role: 'agent', text: greetingFor() }
  ]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);

  // Structured Case Intake. Restored per user so closing the panel, navigating
  // away or a page refresh never throws away a case someone spent time describing.
  const [showCaseIntake, setShowCaseIntake] = useState(false);
  const [caseIntakeStep, setCaseIntakeStep] = useState(0);
  const [caseIntakeData, setCaseIntakeData] = useState<CaseIntakeData>(() => loadCaseIntake());
  const [caseIntakeOutstanding, setCaseIntakeOutstanding] = useState<string[]>([]);
  const [isAnalyzing, setIsAnalyzing] = useState(false);
  const isReviewStep = caseIntakeStep >= INTAKE_STEPS.length;
  const byKeyStep = (key: string) => Math.max(0, INTAKE_STEPS.indexOf(fieldStep(key)));
  const [briefCopied, setBriefCopied] = useState<string | null>(null);
  const copyBrief = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    setBriefCopied(ok ? 'ok' : 'fail');
    setTimeout(() => setBriefCopied(null), 3000);
  };
  const downloadBrief = (text: string) => {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'insaaf-case-brief.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const setIntakeField = (key: string, value: string) => {
    setCaseIntakeData(prev => {
      const next = { ...prev, [key]: value };
      saveCaseIntake(next);
      return next;
    });
  };

  useEffect(() => {
    // Scroll only the panel. scrollIntoView on the sentinel also scrolls the
    // window, and this panel stays mounted inside the floating (hidden) widget.
    const el = messagesContainerRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, [messages]);

  useEffect(() => {
    // Update the greeting when the system language changes and no chat has happened yet
    setMessages(prev => {
      if (prev.length === 1 && prev[0].role === 'agent' && !prev[0].cards) {
        return [{ role: 'agent', text: greetingFor() }];
      }
      return prev;
    });
  }, [currentLang]);

  const label = (en: string, r: string, ur?: string) => (isUr && ur ? ur : rom ? r : en);

  // Navigation chips: the voice chip also hands the current question to the Voice
  // Agent screen, so "ask it out loud" continues the same conversation.
  const handleChipNavigate = (a: AppRoute) => {
    if (a.id === 'voice') {
      const lastQuestion = [...messages].reverse().find(m => m.role === 'user')?.text || '';
      window.dispatchEvent(new CustomEvent('insaaf_handoff_to_voice', { detail: { text: lastQuestion } }));
    }
    onNavigate(a);
  };

  // ---------------------------------------------------------------
  // LOCAL RULE-BASED LAYER — verified directory data + route registry
  // ---------------------------------------------------------------

  // Directory search (findCityInText / searchLawyerCards / searchOrgCards /
  // searchEmergencyCards) lives in ../lib/directorySearch.ts so the Voice Agent
  // queries the same verified records with the same rules.

  const matchRouteIntent = (text: string): AppRoute | null => {
    for (const [re, id] of ROUTE_RULES) {
      if (re.test(text)) {
        const route = getRoute(id);
        if (route) return route;
      }
    }
    return null;
  };

  /** Returns a fully-formed agent message when the intent can be answered locally. */
  const tryLocalIntent = async (text: string): Promise<AgentMsg | null> => {
    // Affordability / free-aid intent — "no budget for a lawyer", "can't afford",
    // "no money", "budget/paise/fees nahi", "muft/free wakeel", "pro bono" — is a
    // request for FREE legal aid, NOT the paid lawyer directory. Detected first so
    // the legal-aid rule (2) claims it even though the word "lawyer" is present,
    // and the lawyer-directory rule (3) defers. Mirrors the backend curated rule.
    const affordSignal = /(?:can'?t|cannot|can not|could not|couldn'?t|unable to|not able to)\s+(?:afford|pay|hire)|\bno\s+(?:money|budget|funds|resources|cash)\b|\b(?:budget|paise|paisa|afford|fees)\s+nahi\b|\bafford\s+(?:nahi|karne)\b|\bnahi\s+(?:afford|bhar|de|kar)\b|\bpro\s*bono\b|\bgarib\b/i.test(text);
    const freeLawyerSignal = /\b(?:muft|free)\s+(?:wakeel|vakeel|advocate|lawyer|legal)\b/i.test(text);
    const lawyerWord = /\b(?:lawyer|wakil|vakeel|wakeel|advocate|attorney|barrister|fees)\b/i.test(text);
    const cannotAffordLawyer = freeLawyerSignal || (affordSignal && lawyerWord);

    // 1. Emergency helplines
    if (/helpline|emergency|dial\s*1\d\d|1099|1991/i.test(text) && !/lawyer|vakeel/i.test(text)) {
      const cards = await searchEmergencyCards(text);
      return {
        role: 'agent',
        text: label(
          "Here are the verified emergency helplines from the national directory. For immediate danger always call **Police 15** first.",
          "Ye verified emergency helplines hain jo national directory se li gayi hain. Khatre ki soorat mein sab se pehle **Police 15** par call karein."
        ),
        cards,
        actions: [getRoute('emergency')].filter(Boolean) as AppRoute[]
      };
    }

    // 2. Legal aid organizations — also claims "can't afford / no budget for a
    // lawyer": a free-aid request routed here (real verified NGOs) rather than to
    // the paid lawyer directory, so a citizen with no money is never asked which
    // city they want a (paid) advocate in.
    if ((/free legal|legal aid|ngo|muft qanooni|organization|foundation|mohtasib|khiradmand/i.test(text) && !/lawyer|vakeel/i.test(text)) || cannotAffordLawyer) {
      const { cards, usedCity } = await searchOrgCards(text);
      if (cards.length > 0) {
        return {
          role: 'agent',
          text: label(
            `I found ${cards.length} verified legal aid organization${cards.length > 1 ? 's' : ''}${usedCity ? ` in ${usedCity}` : ''} for you. All details below come from the verified directory — no fabricated contacts.`,
            `Main ne aap ke liye ${cards.length} verified legal aid organization${cards.length > 1 ? '' : ''}${usedCity ? ` ${usedCity} mein` : ''} dhoundi hain. Neeche di gayi tamam details verified directory se hain — koi jaali contact nahi.`
          ),
          cards,
          actions: [getRoute('legalaid')].filter(Boolean) as AppRoute[]
        };
      }
    }

    // 3. Lawyer directory search (city / specialization / budget) — but NOT when
    // the user cannot afford one; that free-aid case is claimed by rule 2 above.
    if (/lawyer|vakeel|wakil|advocate|attorney|bar council/i.test(text) && !cannotAffordLawyer) {
      const { cards, usedCity, usedSpec, budgetAsked } = await searchLawyerCards(text, rom);
      if (usedCity && cards.length > 0) {
        const feeNote = budgetAsked
          ? label(
            " Note: the Bar Councils do not publish verified fee schedules, so fees cannot be matched from public records. Always confirm fees directly with the advocate.",
            " Note: Bar Councils verified fee schedule publish nahi karte, is liye public records se fee matching mumkin nahi. Fee ki tasdeeq hamesha vakeel se khud karein."
          )
          : "";
        return {
          role: 'agent',
          text: label(
            `Here ${cards.length > 1 ? 'are' : 'is'} ${cards.length} verified advocate${cards.length > 1 ? 's' : ''} in ${usedCity}${usedSpec ? ` (${usedSpec})` : ''}. These are real bar-roll records from the verified directory.${feeNote}`,
            `Ye ${cards.length} verified advocate${usedCity ? ` ${usedCity} mein` : ''}${usedSpec ? ` (${usedSpec})` : ''} hain. Ye asli bar-roll records hain jo verified directory se liye gaye hain.${feeNote}`
          ),
          cards,
          actions: [getRoute('lawyers')].filter(Boolean) as AppRoute[]
        };
      }
      // F6: no city detected — ask for the city instead of showing mixed-city records
      if (!usedCity) {
        return {
          role: 'agent',
          text: label(
            `Which city do you need an advocate in? The verified directory is organized by city, so tell me your city${usedSpec ? ` — I can also narrow the search to ${usedSpec}` : ''} and I will show the verified bar-roll records there.`,
            `Aap ko kis shehar mein vakeel chahiye? Verified directory shehar ke mutabiq hai, is liye apna shehar batayen${usedSpec ? ` — main ${usedSpec} tak talaash seemit bhi kar sakta hoon` : ''} aur main wahan ke verified bar-roll records dikhaunga.`
          ),
          actions: [getRoute('lawyers')].filter(Boolean) as AppRoute[]
        };
      }
      // F6: city given but no verified records there yet — say so honestly
      return {
        role: 'agent',
        text: label(
          `I could not find verified bar-roll records for ${usedCity} in the directory yet. The directory keeps growing — you can open the lawyers page to browse the latest verified entries.`,
          `Directory mein abhi tak ${usedCity} ke verified bar-roll records nahi mile. Directory mein izafa hota rehta hai — taaza verified entries dekhne ke liye lawyers page kholein.`
        ),
        actions: [getRoute('lawyers')].filter(Boolean) as AppRoute[]
      };
    }

    // 3b. F6: bare city name — answer locally with that city's verified directory
    {
      const trimmed = text.trim().toLowerCase();
      if (trimmed.length <= 24 && /^[a-z\s.'\-]+$/.test(trimmed)) {
        const all = await FirestoreService.getLawyers();
        const city = findCityInText(trimmed, all);
        if (city && trimmed === city.toLowerCase()) {
          const { cards } = await searchLawyerCards(city);
          if (cards.length > 0) {
            return {
              role: 'agent',
              text: label(
                `Here ${cards.length > 1 ? 'are' : 'is'} ${cards.length} verified advocate${cards.length > 1 ? 's' : ''} in **${city}** from the verified directory. You can also ask me for a specific specialization or city.`,
                `**${city}** mein ${cards.length} verified advocate hain jo verified directory se hain. Aap kisi khaas specialization ya doosre shehar ke liye bhi pooch sakte hain.`
              ),
              cards,
              actions: [getRoute('lawyers')].filter(Boolean) as AppRoute[]
            };
          }
        }
      }
    }

    // 4. Explicit UI navigation requests only (legal questions go to /api/ai/agent)
    const route = matchRouteIntent(text);
    if (route) {
      return {
        role: 'agent',
        text: label(
          `You can open **${route.labelEn}** for that tool. ${route.description}`,
          `Aap is tool ke liye **${route.labelRoman}** khol sakte hain. ${route.description}`,
          `آپ اس سہولت کے لیے **${route.labelEn}** کھول سکتے ہیں۔`
        ),
        actions: [route]
      };
    }

    // 5. Greeting / general help
    if (/^(hi|hello|hey|salam|salaam|assalam|aadaab|aoa|help|madad|start|begin)[\s!.,]*$/i.test(text.trim())) {
      return {
        role: 'agent',
        text: label(
          "Assalam-o-Alaikum! I can help you with:\n\n1. **Pakistani Legal Questions** — FIRs, property disputes, family law, student rights, cybercrime, and consumer rights.\n2. **Follow-up Guidance** — ask follow-up questions in English, Roman Urdu, or Urdu.\n3. **Verified Lawyers & Legal Aid** — search lawyers by city or find free legal aid organizations and emergency helplines.\n\nType your question below or select a suggestion to begin.",
          "Assalam-o-Alaikum! Main aap ki in maamlaat mein madad kar sakta hoon:\n\n1. **Pakistani Qanooni Sawalat** — FIR, jaidad ke tanazaat, khandani qanoon, student rights, cybercrime, aur consumer rights.\n2. **Follow-up Rehnumai** — English, Roman Urdu ya Urdu mein mazeed sawal poochein.\n3. **Verified Vakeel & Legal Aid** — shehar ke mutabiq vakeel dhoondein ya muft qanooni madad aur emergency helplines dekhein.\n\nNeeche apna sawal likhein ya kisi suggestion par click karein.",
          "السلام علیکم! میں ان معاملات میں آپ کی مدد کر سکتا ہوں:\n\n1. **پاکستانی قانونی سوالات** — ایف آئی آر، جائیداد، خاندانی قوانین، طلبہ کے حقوق اور صارفین کے حقوق۔\n2. **مسلسل رہنمائی** — اردو، رومن اردو یا انگریزی میں مزید سوالات پوچھیں۔\n3. **تصدیق شدہ وکلاء اور قانونی امداد** — شہر کے مطابق وکیل یا مفت قانونی امداد اور ہیلپ لائنز تلاش کریں۔"
        )
      };
    }

    return null;
  };

  const handleSend = async () => {
    const text = input.trim();
    if (!text || isLoading) return;
    setInput("");
    setMessages(prev => [...prev, { role: 'user', text }]);
    setIsLoading(true);
    try {
      const local = await tryLocalIntent(text);
      if (local) {
        setMessages(prev => [...prev, local]);
        return;
      }
      // Legal & follow-up questions go through grounded RAG + Answer Composer.
      // Exclude the synthetic welcome bubble at index 0 so follow-up resolution stays clean.
      const conversationTurns = messages.slice(1);
      const history = conversationTurns
        .filter(m => m.role === 'user' || m.role === 'agent')
        .slice(-8)
        .map(m => ({ role: m.role === 'user' ? 'user' : 'model', content: m.text }));
      const reply = await askLegalAgent(text, currentLang, null, history);
      const actions = reply.actions
        .map(id => getRoute(id))
        .filter((r): r is AppRoute => !!r);
      setMessages(prev => [...prev, {
        role: 'agent',
        text: reply.reply,
        actions,
        sources: reply.sources,
        isOffline: reply.isOffline,
        evidenceVerdict: reply.evidence?.verdict
      }]);
    } catch {
      setMessages(prev => [...prev, {
        role: 'agent',
        text: label(
          "I couldn't process that legal question right now. Please try sending your question again, or browse the Legal Library and Lawyer Directory.",
          "Abhi aap ke sawal ka jawab tayar nahi ho saka. Baraye meharbani kuch der baad dobara koshish karein, ya Legal Library aur Vakeel Directory dekhein.",
          "اس وقت آپ کے سوال کا جواب تیار نہیں ہو سکا۔ براہ کرم کچھ لمحوں بعد دوبارہ کوشش کریں، یا قانونی لائبریری اور وکلاء ڈائریکٹری دیکھیں۔"
        )
      }]);
    } finally {
      setIsLoading(false);
    }
  };

  /**
   * Analyse the collected intake. `intakeQuery` puts the facts themselves into the
   * retrieval query and `intakeToAgentContext` carries them as structured context —
   * the previous build passed `null` here, so the case was collected and then thrown away.
   */
  const handleCaseAnalysis = async () => {
    if (isAnalyzing) return;
    const context = intakeToAgentContext(caseIntakeData);
    if (!context) {
      setMessages(prev => [...prev, {
        role: 'agent',
        text: label(
          "There is nothing in the intake to analyse yet. At least tell me what happened.",
          "Intake mein abhi koi maloomat nahi ke un ka jaiza liya ja sake. Kam az kam yeh batayen ke hua kya."
        )
      }]);
      return;
    }
    const query = intakeQuery(caseIntakeData);
    setMessages(prev => [...prev, { role: 'user', text: query }]);
    setIsAnalyzing(true);
    try {
      const reply = await askLegalAgent(query, currentLang, context, []);
      const actions = reply.actions
        .map(id => getRoute(id))
        .filter((r): r is AppRoute => !!r);
      const brief = buildCaseBrief({ data: caseIntakeData, intake: reply.intake, sources: reply.sources, rom });
      setCaseIntakeOutstanding(outstandingFieldKeys(caseIntakeData, reply.intake));
      setMessages(prev => [...prev, {
        role: 'agent',
        text: reply.reply,
        actions,
        sources: reply.sources,
        isOffline: reply.isOffline,
        evidenceVerdict: reply.evidence?.verdict,
        brief: brief.sections,
        disclaimer: brief.disclaimer
      }]);
    } catch {
      setMessages(prev => [...prev, {
        role: 'agent',
        text: label(
          "The case could not be analysed right now. Your intake answers are kept — try again in a moment.",
          "Abhi case ka jaiza nahi ho saka. Aap ke intake javab mehfooz hain — thori der baad dobara koshish karein."
        )
      }]);
    } finally {
      setIsAnalyzing(false);
    }
  };



  return (
    <div className={cn(
      "flex flex-col",
      embedded ? "h-full w-full" : "max-w-3xl mx-auto h-[calc(100vh-16rem)] min-h-[480px]"
    )}>
      {/* Header */}
      <div className={cn("flex items-center gap-3", embedded ? "mb-3 pr-8" : "mb-6")}>
        <div className={cn("bg-[#01411C] rounded-2xl flex items-center justify-center shadow-lg shadow-[#01411C]/20 shrink-0", embedded ? "w-9 h-9" : "w-12 h-12")}>
          <Bot className={cn("text-white", embedded ? "w-5 h-5" : "w-6 h-6")} />
        </div>
        <div className="min-w-0">
          <h2 className={cn("font-black tracking-tight text-gray-900 truncate", embedded ? "text-base" : "text-2xl")}>
            {label("Insaaf AI Legal Assistant", "Insaaf AI Qanooni Madadgar", "انصاف اے آئی قانونی معاون")}
          </h2>
          {!embedded && (
            <p className="text-xs font-medium text-gray-500 mt-0.5">
              {label(
                "Pakistani legal guidance with verified sources",
                "Pakistani qanooni rehnumai tasdeeq-shuda makhaz ke sath",
                "مستند حوالہ جات کے ساتھ پاکستانی قانونی رہنمائی"
              )}
            </p>
          )}
        </div>
      </div>

      {/* Messages */}
      <div ref={messagesContainerRef} className="flex-1 overflow-y-auto pr-1 space-y-4 pb-4">
        {messages.map((m, i) => (
          <motion.div
            key={i}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.2 }}
            className={cn("flex", m.role === 'user' ? "justify-end" : "justify-start")}
          >
            <div className={cn(
              "max-w-[85%] rounded-3xl px-5 py-4 text-sm leading-relaxed",
              m.role === 'user'
                ? "bg-[#01411C] text-white rounded-br-lg"
                : "bg-white border border-gray-100 shadow-sm text-gray-700 rounded-bl-lg"
            )}>
              {m.role === 'user' ? (
                <p className="whitespace-pre-wrap font-medium">{m.text}</p>
              ) : (
                <div className="space-y-3">
                  <div className="markdown-body text-sm">
                    <MarkdownBody text={m.text} />
                  </div>

                  {/* Case brief A–K — the structured result of the intake analysis */}
                  {m.brief && m.brief.length > 0 && (
                    <div data-testid="case-brief" className="rounded-2xl border border-gray-200 bg-gray-50/60 p-4 space-y-3">
                      <div className="flex items-start justify-between gap-3">
                        <p className="text-[10px] font-black uppercase tracking-widest text-[#01411C]">
                          {label("Case brief", "Case brief")}
                        </p>
                        <div className="flex gap-2 shrink-0">
                          <button
                            data-testid="case-brief-copy"
                            onClick={() => copyBrief(caseBriefToText({ sections: m.brief!, disclaimer: m.disclaimer || '' }))}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-gray-200 text-[10px] font-bold text-gray-600 hover:border-[#01411C] hover:text-[#01411C] transition-all"
                          >
                            {briefCopied === 'ok'
                              ? <><CheckCircle2 className="w-3 h-3" /> {label("Copied", "Copy ho gaya")}</>
                              : briefCopied === 'fail'
                                ? <><AlertCircle className="w-3 h-3" /> {label("Copy failed", "Copy nahi hua")}</>
                                : <><ClipboardList className="w-3 h-3" /> {label("Copy", "Copy")}</>}
                          </button>
                          <button
                            data-testid="case-brief-download"
                            onClick={() => downloadBrief(caseBriefToText({ sections: m.brief!, disclaimer: m.disclaimer || '' }))}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-white border border-gray-200 text-[10px] font-bold text-gray-600 hover:border-[#01411C] hover:text-[#01411C] transition-all"
                          >
                            <Download className="w-3 h-3" /> {label("Download", "Download")}
                          </button>
                        </div>
                      </div>
                      <div className="space-y-2.5">
                        {m.brief.map(s => (
                          <div key={s.id}>
                            <p className="text-[10px] font-black uppercase tracking-widest text-gray-500">{s.title}</p>
                            <ul className="mt-0.5 space-y-1">
                              {s.lines.map((line, li) => (
                                <li key={li} className="text-xs text-gray-700 whitespace-pre-wrap break-words leading-relaxed">{line}</li>
                              ))}
                            </ul>
                          </div>
                        ))}
                      </div>
                      {m.disclaimer && (
                        <p className="text-[10px] text-gray-500 bg-amber-50 border border-amber-100 rounded-xl px-3 py-2 leading-relaxed">
                          {m.disclaimer}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Directory cards (verified local data) */}
                  {m.cards && m.cards.length > 0 && (
                    <div className="space-y-2 pt-1">
                      {m.cards.map((c, ci) => (
                        <div key={ci} className="p-3 bg-gray-50 rounded-2xl border border-gray-100">
                          {c.kind === 'lawyer' && (
                            <div className="flex items-start gap-3">
                              <div className="w-8 h-8 bg-emerald-100 rounded-xl flex items-center justify-center shrink-0">
                                <Scale className="w-4 h-4 text-[#01411C]" />
                              </div>
                              <div className="min-w-0">
                                <p className="text-xs font-black text-gray-900 truncate">{c.record.fullName}</p>
                                <p className="text-[11px] text-gray-500 flex items-center gap-1 mt-0.5">
                                  <MapPin className="w-3 h-3 shrink-0" /> {c.record.city}{c.record.province ? `, ${c.record.province}` : ''}
                                </p>
                                <p className="text-[11px] text-gray-500 flex items-center gap-1 mt-0.5">
                                  <Briefcase className="w-3 h-3 shrink-0" /> {c.record.specialization}
                                </p>
                                <p className="text-[10px] text-gray-400 mt-1">
                                  {c.record.enrollmentNumber ? `${label("Enrollment", "Enrollment")}: ${c.record.enrollmentNumber} · ` : ''}
                                  {c.record.barCouncil || ''} · {c.record.verifiedStatus}
                                </p>
                              </div>
                            </div>
                          )}
                          {c.kind === 'org' && (
                            <div className="flex items-start gap-3">
                              <div className="w-8 h-8 bg-blue-100 rounded-xl flex items-center justify-center shrink-0">
                                <Building2 className="w-4 h-4 text-blue-700" />
                              </div>
                              <div className="min-w-0">
                                <p className="text-xs font-black text-gray-900 truncate">{c.record.name}</p>
                                <p className="text-[11px] text-gray-500 mt-0.5 line-clamp-2">{c.record.description}</p>
                                <div className="flex flex-wrap gap-x-3 gap-y-0.5 mt-1 text-[10px] text-gray-400">
                                  {c.record.phone && <span className="flex items-center gap-1"><Phone className="w-3 h-3" /> {c.record.phone}</span>}
                                  {c.record.website && (
                                    <a href={c.record.website} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 text-[#01411C] hover:underline">
                                      {label("Website", "Website")} <ExternalLink className="w-3 h-3" />
                                    </a>
                                  )}
                                </div>
                              </div>
                            </div>
                          )}
                          {c.kind === 'emergency' && (
                            <div className="flex items-start gap-3">
                              <div className="w-8 h-8 bg-red-100 rounded-xl flex items-center justify-center shrink-0">
                                <Phone className="w-4 h-4 text-red-600" />
                              </div>
                              <div className="min-w-0">
                                <p className="text-xs font-black text-gray-900 truncate">{c.record.name}</p>
                                <p className="text-[11px] font-bold text-red-600 mt-0.5">{c.record.phone}</p>
                                <p className="text-[10px] text-gray-400 mt-0.5 line-clamp-2">{c.record.description}</p>
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Navigation action chips — only ids from the route registry */}
                  {m.actions && m.actions.length > 0 && (
                    <div className="flex flex-wrap gap-2 pt-1">
                      {m.actions.map(a => (
                        <button
                          key={a.id}
                          onClick={() => handleChipNavigate(a)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#01411C] text-white text-[11px] font-bold hover:scale-105 active:scale-95 transition-all shadow-sm"
                        >
                          <Navigation className="w-3 h-3" />
                          {label(`Open ${a.labelEn}`, `Kholen ${a.labelRoman}`)} →
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Sources — compact citations (F14: never bulky citation blocks) */}
                  {showSources && m.sources && m.sources.length > 0 && (
                    <div className="pt-1 border-t border-gray-100">
                      {m.sources.map((s, si) => {
                        const ref = provisionLabel(s);
                        const heading = s.title || ref;
                        if (!heading) return null;
                        return (
                        <div key={si} className="text-[10px] text-gray-400 flex items-center gap-1.5 mt-1.5 flex-wrap">
                          <ShieldCheck className="w-3 h-3 shrink-0 text-[#01411C]" />
                          {heading}
                          {s.authority ? ` · ${s.authority}` : ''}
                          {s.title && ref ? ` · ${ref}` : ''}
                          {onOpenLibrary && getLibrarySectionId(s.domain) && (
                            <button
                              onClick={() => onOpenLibrary(getLibrarySectionId(s.domain)!)}
                              className="text-[#01411C] hover:underline flex items-center gap-0.5 shrink-0 font-bold"
                            >
                              <BookOpen className="w-3 h-3" /> {label("Library", "Library")}
                            </button>
                          )}
                          {s.sourceURL && (
                            <a href={s.sourceURL} target="_blank" rel="noopener noreferrer" className="text-[#01411C] hover:underline flex items-center gap-0.5 shrink-0">
                              <ExternalLink className="w-3 h-3" />
                            </a>
                          )}
                        </div>
                        );
                      })}
                    </div>
                  )}

                  {(() => {
                    const badge = evidenceBadge(m.evidenceVerdict, 'legal', (m.sources || []).length > 0);
                    if (!badge) return null;
                    return (
                      <p className={cn(
                        "text-[10px] font-bold rounded-full px-3 py-1 inline-flex items-center gap-1.5 border",
                        badge.grounded
                          ? "text-emerald-700 bg-emerald-50 border-emerald-100"
                          : "text-amber-700 bg-amber-50 border-amber-100"
                      )}>
                        {badge.grounded
                          ? <CheckCircle2 className="w-3 h-3" />
                          : <AlertCircle className="w-3 h-3" />}
                        {badge.label}
                      </p>
                    );
                  })()}
                </div>
              )}
            </div>
          </motion.div>
        ))}

        {isLoading && (
          <div className="flex justify-start">
            <div className="bg-white border border-gray-100 shadow-sm rounded-3xl rounded-bl-lg px-5 py-4 flex items-center gap-2">
              <Loader2 className="w-4 h-4 animate-spin text-[#01411C]" />
              <span className="text-xs font-bold text-gray-500">
                {label("Checking verified legal sources...", "Tasdeeq-shuda qanooni makhaz check ho rahe hain...", "مستند قانونی حوالہ جات دیکھے جا رہے ہیں...")}
              </span>
            </div>
          </div>
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Suggestions */}
      <div className="flex gap-2 overflow-x-auto no-scrollbar py-2 shrink-0">
        {SUGGESTIONS.map((s, i) => {
          const textVal = isUr ? s.ur : rom ? s.roman : s.en;
          return (
            <button
              key={i}
              type="button"
              onClick={() => { setInput(textVal); }}
              className="px-3.5 py-2 rounded-full bg-white border border-gray-200 text-[11px] font-bold text-gray-600 hover:border-[#01411C] hover:text-[#01411C] transition-all whitespace-nowrap shrink-0"
            >
              {textVal}
            </button>
          );
        })}
        <button
          type="button"
          data-testid="case-intake-toggle"
          onClick={() => { setShowCaseIntake(!showCaseIntake); setCaseIntakeStep(0); }}
          className={cn("px-3.5 py-2 rounded-full border text-[11px] font-bold transition-all whitespace-nowrap shrink-0 flex items-center gap-1.5",
            showCaseIntake ? "bg-[#01411C] border-[#01411C] text-white" : "bg-white border-gray-200 text-gray-600 hover:border-[#01411C] hover:text-[#01411C]")}
        >
          <ClipboardList className="w-3.5 h-3.5" /> {label("Case Intake", "Case Intake", "کیس کی تفصیل")}
        </button>
      </div>

      {/* Input */}
      <div className="shrink-0 pt-2">
        <div className="flex items-center gap-2 bg-white border border-gray-200 rounded-full p-2 shadow-sm focus-within:ring-4 focus-within:ring-[#01411C]/5 transition-all">
          <Sparkles className="w-4 h-4 text-[#01411C] ml-3 shrink-0" />
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
            placeholder={label(
              "Ask a legal question in English, Roman Urdu, or Urdu...",
              "English, Roman Urdu ya Urdu mein qanooni sawal poochein...",
              "اردو، رومن اردو یا انگریزی میں قانونی سوال پوچھیں..."
            )}
            className="flex-1 text-sm font-medium bg-transparent outline-none placeholder:text-gray-400 py-2 min-w-0"
            maxLength={2000}
          />
          <button
            type="button"
            onClick={handleSend}
            disabled={!input.trim() || isLoading}
            className="w-10 h-10 rounded-full bg-[#01411C] text-white flex items-center justify-center disabled:opacity-40 hover:scale-105 active:scale-95 transition-all shrink-0"
            aria-label={label("Send", "Bhejen", "بھیجیں")}
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
        <p className="text-center text-[10px] text-gray-400 font-medium mt-2">
          {label(
            "Informational guidance from verified Pakistani legal records — consult an advocate for court advice.",
            "Tasdeeq-shuda Pakistani qanooni records se maloomati rehnumai — adalti mashware ke liye vakeel se rabta karein.",
            "پاکستانی قانونی ریکارڈ سے معلوماتی رہنمائی — عدالتی مشورے کے لیے مستند وکیل سے رجوع کریں۔"
          )}
        </p>
      </div>

      {/* Structured Case Intake Panel — 12 items, every one skippable, reviewed
          and editable before anything is analysed. */}
      {showCaseIntake && (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pt-4 border-t border-gray-100 mt-2">
          <div data-testid="case-intake-panel" className="bg-white rounded-3xl border border-gray-100 shadow-xl p-6 space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-[#01411C]/10 text-[#01411C] flex items-center justify-center">
                  <ClipboardList className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm font-black text-gray-900">{label("Structured Case Intake", "Structured Case Intake")}</h3>
                  <p className="text-[10px] text-gray-400 font-medium">
                    {isReviewStep
                      ? label("Review before analysis", "Jaiza se pehle check karen")
                      : `${label("Step", "Qadam")} ${caseIntakeStep + 1} / ${INTAKE_STEPS.length + 1}`}
                  </p>
                </div>
              </div>
              <button onClick={() => setShowCaseIntake(false)} aria-label={label("Close", "Band karen")} title={label("Close", "Band karen")} className="text-[10px] font-black uppercase tracking-widest text-gray-400 hover:text-gray-900">
                ✕
              </button>
            </div>

            <p className="text-[10px] text-gray-400 font-medium">
              {label(
                "Anything you leave blank is reported as missing — Insaaf AI never fills a case fact in for you. Your answers are kept on this device for you alone.",
                "Jo jagah aap khali chhoren ge, wohi kami batayi jayegi — Insaaf AI aap ke liye koi qanooni baat ijadah nahi karta. Aap ke javab sirf aap ke liye is device par mehfooz hain."
              )}
            </p>

            {caseIntakeOutstanding.length > 0 && (
              <div data-testid="case-intake-still-needed" className="p-3 rounded-2xl bg-amber-50 border border-amber-200">
                <p className="text-[10px] font-black uppercase tracking-widest text-amber-800 mb-1">
                  {label("The verified records still need", "Tasdeeq shuda records ko abhi yeh chahiye")}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {caseIntakeOutstanding.map(k => (
                    <button
                      key={k}
                      data-testid={`intake-jump-${k}`}
                      onClick={() => setCaseIntakeStep(byKeyStep(k))}
                      className="px-2 py-1 rounded-lg bg-white border border-amber-300 text-[10px] font-bold text-amber-800 hover:bg-amber-100"
                    >
                      {fieldLabel(k, rom)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {!isReviewStep && CASE_INTAKE_FIELDS.filter(f => f.step === INTAKE_STEPS[caseIntakeStep]).map(f => (
              <div key={f.key} className="space-y-2">
                <label htmlFor={`intake-${f.key}`} className="text-[10px] font-black uppercase tracking-widest text-gray-400">
                  {rom ? f.labelRoman : f.labelEn}
                  <span className="normal-case font-medium text-gray-300"> · {label("optional", "ikhtiyari")}</span>
                </label>
                {f.kind === 'choice' ? (
                  <div className="grid grid-cols-3 gap-2" role="group" aria-label={rom ? f.labelRoman : f.labelEn}>
                    {(f.options || []).map(o => (
                      <button
                        key={o.value}
                        type="button"
                        id={`intake-${f.key}-${o.value}`}
                        data-testid={`intake-${f.key}-${o.value}`}
                        aria-pressed={caseIntakeData[f.key] === o.value}
                        onClick={() => setIntakeField(f.key, caseIntakeData[f.key] === o.value ? '' : o.value)}
                        className={cn("px-3 py-2 rounded-xl border text-[10px] font-black uppercase tracking-wider transition-all",
                          caseIntakeData[f.key] === o.value
                            ? o.value === 'high' ? 'bg-red-100 border-red-300 text-red-800'
                              : o.value === 'medium' ? 'bg-amber-100 border-amber-300 text-amber-800'
                              : 'bg-green-100 border-green-300 text-green-800'
                            : 'bg-gray-50 border-gray-200 text-gray-500 hover:border-gray-400')}
                      >
                        {rom ? o.roman : o.en}
                      </button>
                    ))}
                  </div>
                ) : (
                  <textarea
                    id={`intake-${f.key}`}
                    data-testid={`intake-${f.key}`}
                    value={caseIntakeData[f.key] || ''}
                    onChange={(e) => setIntakeField(f.key, e.target.value)}
                    rows={f.kind === 'area' ? 3 : 1}
                    maxLength={1200}
                    placeholder={rom ? (f.helpRoman || "Likhein…") : (f.helpEn || "Type here…")}
                    className="w-full bg-gray-50 border border-gray-200 rounded-2xl py-3 px-4 text-sm font-medium text-gray-900 placeholder-gray-400 focus:ring-4 focus:ring-[#01411C]/5 outline-none resize-none"
                  />
                )}
                {f.kind === 'choice' && (f.helpEn || f.helpRoman) && (
                  <p className="text-[10px] text-gray-400">{rom ? f.helpRoman : f.helpEn}</p>
                )}
              </div>
            ))}

            {isReviewStep && (
              <div className="space-y-2">
                {CASE_INTAKE_FIELDS.map(f => (
                  <div key={f.key} data-testid={`intake-review-${f.key}`} className="flex items-start justify-between gap-3 p-3 rounded-2xl bg-gray-50 border border-gray-100">
                    <div className="min-w-0">
                      <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">{rom ? f.labelRoman : f.labelEn}</p>
                      <p className={cn("text-xs mt-0.5 whitespace-pre-wrap break-words", caseIntakeData[f.key] ? "text-gray-800" : "text-gray-400 italic")}>
                        {caseIntakeData[f.key] || label("Not stated", "Bayan nahi kiya gaya")}
                      </p>
                    </div>
                    <button
                      onClick={() => setCaseIntakeStep(INTAKE_STEPS.indexOf(f.step))}
                      className="text-[10px] font-black uppercase tracking-wider text-[#01411C] hover:underline shrink-0"
                    >
                      {label("Edit", "Tarmeem")}
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                onClick={() => setCaseIntakeStep(Math.max(0, caseIntakeStep - 1))}
                disabled={caseIntakeStep === 0}
                className="px-4 py-2 rounded-xl border border-gray-200 text-[10px] font-black uppercase tracking-wider text-gray-500 hover:border-gray-400 disabled:opacity-30 transition-all"
              >
                {label("Back", "Wapas")}
              </button>
              <div className="flex flex-wrap gap-2">
                {!isReviewStep && (
                  <button
                    data-testid="case-intake-skip"
                    onClick={() => setCaseIntakeStep(Math.min(INTAKE_STEPS.length, caseIntakeStep + 1))}
                    className="px-4 py-2 rounded-xl border border-gray-200 text-[10px] font-black uppercase tracking-wider text-gray-500 hover:border-gray-400 transition-all"
                  >
                    {label("Skip question", "Sawal chhoren")}
                  </button>
                )}
                {!isReviewStep ? (
                  <button
                    data-testid="case-intake-next"
                    onClick={() => setCaseIntakeStep(Math.min(INTAKE_STEPS.length, caseIntakeStep + 1))}
                    className="px-4 py-2 rounded-xl bg-[#01411C] text-white text-[10px] font-black uppercase tracking-wider hover:scale-105 transition-all flex items-center gap-1.5"
                  >
                    {caseIntakeStep === INTAKE_STEPS.length - 1 ? label("Review", "Jaiza") : label("Next", "Agla")} <CheckCircle2 className="w-3.5 h-3.5" />
                  </button>
                ) : (
                  <button
                    data-testid="case-intake-analyse"
                    onClick={handleCaseAnalysis}
                    disabled={isAnalyzing}
                    className="px-4 py-2 rounded-xl bg-[#01411C] text-white text-[10px] font-black uppercase tracking-wider hover:scale-105 disabled:opacity-50 transition-all flex items-center gap-1.5"
                  >
                    {isAnalyzing
                      ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      : <Scale className="w-3.5 h-3.5" />}
                    {label("Analyse my case", "Mera case jaizen")}
                  </button>
                )}
                <button
                  data-testid="case-intake-clear"
                  onClick={() => { clearCaseIntake(); setCaseIntakeData({}); setCaseIntakeOutstanding([]); setCaseIntakeStep(0); }}
                  className="px-4 py-2 rounded-xl border border-gray-200 text-[10px] font-black uppercase tracking-wider text-gray-400 hover:border-red-300 hover:text-red-600 transition-all"
                >
                  {label("Clear intake", "Intake mitayen")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
