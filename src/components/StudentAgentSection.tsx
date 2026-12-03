import { useState, useRef, useEffect } from "react";
import { motion } from "motion/react";
import DOMPurify from "dompurify";
import {
  GraduationCap,
  Send,
  Loader2,
  Sparkles,
  ShieldCheck,
  BookOpen,
  ExternalLink,
  AlertTriangle,
  CheckCircle2,
  FileText,
  Navigation,
  ClipboardList,
  HelpCircle,
  Copy,
  Check,
  Save,
  RotateCcw,
  Building2,
  MapPin,
  Scale,
  PhoneCall,
} from "lucide-react";
import { MarkdownBody } from "./MarkdownBody";
import {
  askStudentRightsAgent,
  generateDraftFromRequest,
  getStudentAgentStatus,
  normalizeStudentHistory,
  StudentAgentError,
  type AgentContext,
  type AgentSource,
  type StudentAgentResponse,
  type StudentCaseSummary,
  type StudentCitationWarning,
  type StudentDraftSuggestion,
} from "../services/aiRuntime";
import { getRoute, type AppRoute } from "../config/appRoutes";
import { getLibrarySectionId } from "../config/ragDomainMap";
import { getCurrentLanguage, useLanguageVersion } from "../lib/i18n";
import { evidenceBadge } from "../lib/answerEvidence";
import { provisionLabel } from "../lib/sourceLabel";
import { copyTextToClipboard } from "../lib/clipboard";
import { StorageService, type EvidenceVerdict } from "../services/storage";
import { FirestoreService } from "../services/firestoreService";
import { useAuth } from "../contexts/AuthContext";
import { useSettings } from "../lib/settings";
import { cn } from "./Layout";

type StudentMsg =
  | { role: "user"; text: string }
  | {
      role: "agent";
      text: string;
      isGreeting?: boolean;
      isError?: boolean;
      errorCode?: string;
      retryPrompt?: string;
      followUpQuestions?: string[];
      caseSummary?: StudentCaseSummary;
      draftSuggestion?: StudentDraftSuggestion;
      actions?: AppRoute[];
      sources?: AgentSource[];
      evidenceVerdict?: EvidenceVerdict;
      citationWarning?: StudentCitationWarning | null;
    };

const STUDENT_STARTERS = [
  {
    en: "My university refused to refund my fee after I withdrew in the first week",
    roman: "Meri university ne pehle hafte admission withdraw par fee refund se inkar kar diya",
    ur: "پہلے ہفتے داخلہ واپس لینے پر میری یونیورسٹی نے فیس واپس کرنے سے انکار کر دیا",
    labelEn: "Fee Refund Policy",
    labelRoman: "Fee Refund Rule",
    labelUr: "فیس واپسی پالیسی",
  },
  {
    en: "I received a disciplinary show-cause notice from my department",
    roman: "Mujhe department se disciplinary show-cause notice mila hai",
    ur: "مجھے اپنے ڈیپارٹمنٹ سے تادیبی شو کاز نوٹس ملا ہے",
    labelEn: "Show-Cause Notice",
    labelRoman: "Show-Cause Notice",
    labelUr: "شو کاز نوٹس",
  },
  {
    en: "A faculty member or classmate is harassing me on campus / online",
    roman: "Campus ya online teacher ya student ki taraf se harassment ho rahi hai",
    ur: "کیمپس یا آن لائن استاد یا طالب علم کی طرف سے ہراسانی ہو رہی ہے",
    labelEn: "Campus Harassment",
    labelRoman: "Harassment Shikayat",
    labelUr: "ہراسانی کی شکایت",
  },
  {
    en: "My exam paper marks seem unfair and I want rechecking rules",
    roman: "Mere exam ke marks kam lage hain aur mujhe rechecking ka tareeqa chahiye",
    ur: "میرے امتحان کے نمبر غیر منصفانہ لگتے ہیں اور مجھے ری چیکنگ کے قواعد جاننے ہیں",
    labelEn: "Exam Rechecking",
    labelRoman: "Exam Rechecking",
    labelUr: "امتحانی ری چیکنگ",
  },
  {
    en: "Hostel administration is threatening abrupt eviction without notice",
    roman: "Hostel administration bina notice room khali karwane ki dhamki de rahi hai",
    ur: "ہاسٹل انتظامیہ بغیر نوٹس اچانک کمرہ خالی کرانے کی دھمکی دے رہی ہے",
    labelEn: "Hostel Dispute",
    labelRoman: "Hostel Masla",
    labelUr: "ہاسٹل کا مسئلہ",
  },
  {
    en: "How do I get HEC degree attestation or equivalence and a transcript?",
    roman: "HEC degree attestation, equivalence ya transcript ka tareeqa kya hai?",
    ur: "ایچ ای سی ڈگری کی تصدیق، ایکوئیلینس یا ٹرانسکرپٹ حاصل کرنے کا طریقہ کیا ہے؟",
    labelEn: "HEC Attestation",
    labelRoman: "HEC Attestation",
    labelUr: "ایچ ای سی تصدیق",
  },
];

const GREETING_EN =
  "Assalam-o-Alaikum! I am the **Student Rights AI Agent** — dedicated to helping students across Pakistan understand university & HEC policies, fundamental constitutional rights, anti-harassment remedies, exam & fee disputes, and formal complaint drafting.\n\nDescribe what happened (include your university/college name, city, and any notice or receipt you have) to get grounded guidance.";

const GREETING_ROMAN =
  "Assalam-o-Alaikum! Main **Student Rights AI Agent** hoon — Pakistan ke talaba ko university aur HEC policies, bunyadi aaini haqooq, harassment se bachao, exam ya fee masail, aur official complaint drafting mein madad ke liye.\n\nApna masla tafseel se likhein (university/college ka naam, shehar aur agar koi notice ya challan hai to woh bhi batayein).";

const GREETING_UR =
  "السلام علیکم! میں **اسٹوڈنٹ رائٹس AI ایجنٹ** ہوں — پاکستان بھر کے طلبہ کو یونیورسٹی اور HEC پالیسیوں، بنیادی آئینی حقوق، ہراسانی سے تحفظ، امتحانی و فیس تنازعات اور باضابطہ شکایت تیار کرنے میں مدد کے لیے۔\n\nاپنا مسئلہ تفصیل سے بیان کریں (یونیورسٹی/کالج کا نام، شہر اور اگر کوئی نوٹس یا فیس رسید موجود ہو تو وہ بھی لکھیں)۔";

export default function StudentAgentSection({
  onNavigate,
  onOpenLibrary,
  onOpenLegalAid,
}: {
  onNavigate: (route: AppRoute) => void;
  onOpenLibrary?: (sectionId: string) => void;
  onOpenLegalAid?: (tab: "directory" | "process" | "aid") => void;
}) {
  const { user } = useAuth();
  const currentLang = getCurrentLanguage();
  const rom = currentLang === "roman_urdu";
  const ur = currentLang === "ur";
  const showSources = useSettings().showSourceDetails;
  useLanguageVersion();

  const label = (en: string, r: string, u?: string) => (ur && u ? u : rom ? r : en);
  const greetingText = ur ? GREETING_UR : rom ? GREETING_ROMAN : GREETING_EN;

  const [configState, setConfigState] = useState<{
    checked: boolean;
    configured: boolean;
    error: string | null;
  }>({ checked: false, configured: true, error: null });

  const [messages, setMessages] = useState<StudentMsg[]>(() => [
    { role: "agent", text: greetingText, isGreeting: true },
  ]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);

  // Multi-turn structured context carried across turns
  const [agentContext, setAgentContext] = useState<AgentContext | null>(null);
  const [institutionInput, setInstitutionInput] = useState("");
  const [locationInput, setLocationInput] = useState("");
  const [showContextBar, setShowContextBar] = useState(false);

  // Latest structured outputs for the side Understanding / Action panel
  const [latestSummary, setLatestSummary] = useState<StudentCaseSummary | null>(null);
  const [latestDraftSuggestion, setLatestDraftSuggestion] =
    useState<StudentDraftSuggestion | null>(null);

  // Inline complaint drafting modal/panel state
  const [draftHtml, setDraftHtml] = useState<string | null>(null);
  const [draftMissing, setDraftMissing] = useState<string[]>([]);
  const [isDrafting, setIsDrafting] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [copiedDraft, setCopiedDraft] = useState(false);
  const [savedDraft, setSavedDraft] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    getStudentAgentStatus()
      .then((s) => {
        if (cancelled) return;
        setConfigState({
          checked: true,
          configured: s.configured,
          error: s.configured
            ? null
            : label(
                "GEMINI_API_KEY is not configured on the server. Add GEMINI_API_KEY in AI Studio Settings > Secrets (or your server environment) to enable the Student Rights AI Agent.",
                "Server par GEMINI_API_KEY set nahi hai. Live Student Rights AI Agent chalane ke liye AI Studio Settings > Secrets mein GEMINI_API_KEY shamil karen."
              ),
        });
      })
      .catch(() => {
        if (!cancelled) {
          setConfigState({ checked: true, configured: true, error: null });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [currentLang]);

  useEffect(() => {
    setMessages((prev) => {
      if (prev.length === 1 && prev[0].role === "agent" && !prev[0].isError) {
        return [{ role: "agent", text: greetingText, isGreeting: true }];
      }
      return prev;
    });
  }, [currentLang]);

  useEffect(() => {
    const el = messagesContainerRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [messages, isLoading]);

  const buildEffectiveContext = (): AgentContext | null => {
    const inst = institutionInput.trim();
    const loc = locationInput.trim();
    if (!agentContext && !inst && !loc) return null;
    return {
      ...(agentContext || {}),
      domain: "education",
      ...(inst ? { institution: inst } : {}),
      ...(loc ? { location: loc } : {}),
    };
  };

  const handleSendText = async (overrideText?: string, baseMessages?: StudentMsg[]) => {
    const text = (overrideText ?? input).trim();
    if (!text || isLoading) return;
    if (!overrideText) setInput("");

    const startingMessages = baseMessages ?? messages;
    const nextMessages: StudentMsg[] = [...startingMessages, { role: "user", text }];
    setMessages(nextMessages);
    setIsLoading(true);
    setDraftError(null);

    try {
      const priorConversationTurns = nextMessages
        .slice(0, -1)
        .filter((m) => !(m.role === "agent" && (m.isError || m.isGreeting)));
      const history = normalizeStudentHistory(priorConversationTurns, {
        maxItems: 16,
      });

      const res: StudentAgentResponse = await askStudentRightsAgent(
        text,
        currentLang,
        buildEffectiveContext(),
        history
      );

      setConfigState({ checked: true, configured: true, error: null });
      if (res.updatedContext) setAgentContext(res.updatedContext);
      if (res.caseSummary) setLatestSummary(res.caseSummary);
      if (res.draftSuggestion) setLatestDraftSuggestion(res.draftSuggestion);

      const routeChips = (res.actions || [])
        .map((id) => getRoute(id))
        .filter((r): r is AppRoute => !!r);

      const replyText = typeof res.reply === "string" && res.reply.trim()
        ? res.reply
        : label(
            "I could not generate a complete text reply for this turn. Please clarify your question.",
            "Is sawal ke liye mukammal jawab tayyar nahi ho saka. Baraye meharbani apna sawal wazeh likhen."
          );

      setMessages((prev) => [
        ...prev,
        {
          role: "agent",
          text: replyText,
          followUpQuestions: res.followUpQuestions,
          caseSummary: res.caseSummary,
          draftSuggestion: res.draftSuggestion,
          actions: routeChips,
          sources: res.sources,
          evidenceVerdict: res.evidence?.verdict,
          citationWarning: res.citationWarning || null,
        },
      ]);
    } catch (err) {
      if (err instanceof StudentAgentError) {
        if (err.code === "GEMINI_NOT_CONFIGURED") {
          setConfigState({
            checked: true,
            configured: false,
            error: err.message,
          });
        }
        setMessages((prev) => [
          ...prev,
          {
            role: "agent",
            text: err.message,
            isError: true,
            errorCode: err.code,
            retryPrompt: err.code === "GEMINI_NOT_CONFIGURED" ? undefined : text,
          },
        ]);
      } else {
        setMessages((prev) => [
          ...prev,
          {
            role: "agent",
            text: label(
              "The Student Rights AI Agent could not complete this request right now.",
              "Student Rights AI Agent is waqt yeh darkhwast mukammal nahi kar saka."
            ),
            isError: true,
            errorCode: "REQUEST_FAILED",
            retryPrompt: text,
          },
        ]);
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleRetryError = (errorIdx: number, retryPrompt: string) => {
    if (isLoading || !retryPrompt.trim()) return;
    const prevMsg = errorIdx > 0 ? messages[errorIdx - 1] : null;
    const removePrecedingUser = prevMsg?.role === "user" && prevMsg.text === retryPrompt;
    const cleaned = messages.filter((_, i) => i !== errorIdx && !(removePrecedingUser && i === errorIdx - 1));
    void handleSendText(retryPrompt, cleaned);
  };

  const handleFollowUpClick = (question: string) => {
    setInput(question ? `(${question}) ` : "");
    inputRef.current?.focus();
  };

  const handleGenerateComplaintDraft = async (suggestion: StudentDraftSuggestion) => {
    if (!suggestion?.requestText || isDrafting) return;
    setIsDrafting(true);
    setDraftError(null);
    setSavedDraft(false);
    try {
      const result = await generateDraftFromRequest(suggestion.requestText, "en");
      if (!result.html) {
        throw new Error("Draft response was empty.");
      }
      setDraftHtml(DOMPurify.sanitize(result.html));
      setDraftMissing(result.missingInformation || []);
    } catch (err: any) {
      setDraftError(
        err?.message ||
          label(
            "Could not generate the draft right now. You can open Document Drafter directly.",
            "Draft abhi tayyar nahi ho saka. Aap seedha Document Drafter khol sakte hain."
          )
      );
    } finally {
      setIsDrafting(false);
    }
  };

  const handleCopyDraft = async () => {
    if (!draftHtml) return;
    const tmp = document.createElement("div");
    tmp.innerHTML = DOMPurify.sanitize(draftHtml);
    const ok = await copyTextToClipboard(tmp.innerText || tmp.textContent || "");
    if (ok) {
      setCopiedDraft(true);
      setTimeout(() => setCopiedDraft(false), 2500);
    }
  };

  const handleSaveDraft = async () => {
    if (!draftHtml) return;
    const title = latestDraftSuggestion?.title || "Student Complaint / Application";
    const draft = {
      id: `student_draft_${Date.now()}`,
      templateKey: "academic_student_complaint",
      templateTitle: title,
      formData: {
        institution: latestSummary?.institution || institutionInput || "",
        jurisdiction: latestSummary?.jurisdiction || locationInput || "",
        requestText: latestDraftSuggestion?.requestText || "",
      },
      content: draftHtml,
      createdAt: Date.now(),
    };
    StorageService.saveDraft(draft);
    if (user) {
      try {
        await FirestoreService.saveDraft(user.uid, draft);
      } catch {
        // Local vault save already succeeded
      }
    }
    setSavedDraft(true);
  };

  const handleResetCase = () => {
    setMessages([{ role: "agent", text: greetingText, isGreeting: true }]);
    setAgentContext(null);
    setLatestSummary(null);
    setLatestDraftSuggestion(null);
    setDraftHtml(null);
    setDraftMissing([]);
    setDraftError(null);
    setInput("");
  };

  const urgencyBadgeClass = (urgency?: string) => {
    if (urgency === "high") return "bg-red-50 text-red-700 border-red-200";
    if (urgency === "low") return "bg-emerald-50 text-emerald-700 border-emerald-200";
    return "bg-amber-50 text-amber-800 border-amber-200";
  };

  return (
    <div className="space-y-6">
      {/* Header Banner */}
      <div className="bg-white rounded-[2rem] border border-gray-100 shadow-sm p-5 sm:p-7 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-4">
          <div className="w-12 h-12 sm:w-14 sm:h-14 rounded-2xl bg-[#01411C] flex items-center justify-center shadow-lg shadow-[#01411C]/20 shrink-0">
            <GraduationCap className="w-6 h-6 sm:w-7 sm:h-7 text-white" />
          </div>
          <div>
            <h1 className="text-xl sm:text-2xl font-black tracking-tight text-gray-900">
              {label("Student Rights AI Agent", "Student Rights AI Agent")}
            </h1>
            <p className="text-xs sm:text-sm text-gray-500 font-medium mt-0.5">
              {label(
                "Case understanding, verified HEC & Pakistani law retrieval, follow-up clarification, and complaint drafting for students.",
                "Talaba ke liye case ki samajh, tasdeeq-shuda HEC aur Pakistani qanoon ki talaash, follow-up sawalat aur shikayat drafting."
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowContextBar(!showContextBar)}
            className={cn(
              "px-3.5 py-2 rounded-full border text-xs font-bold flex items-center gap-1.5 transition-all",
              showContextBar
                ? "bg-[#01411C] text-white border-[#01411C]"
                : "bg-gray-50 text-gray-700 border-gray-200 hover:border-[#01411C]"
            )}
          >
            <Building2 className="w-3.5 h-3.5" />
            {label("University / City", "University / Shehar")}
          </button>
          <button
            type="button"
            onClick={() =>
              onOpenLibrary
                ? onOpenLibrary("domain_education")
                : onNavigate(getRoute("library")!)
            }
            className="px-3.5 py-2 rounded-full border border-gray-200 bg-white text-xs font-bold text-gray-700 hover:border-[#01411C] hover:text-[#01411C] flex items-center gap-1.5 transition-all"
          >
            <BookOpen className="w-3.5 h-3.5" />
            {label("Education Rights Library", "Education Rights Library")}
          </button>
          <button
            type="button"
            onClick={handleResetCase}
            className="px-3.5 py-2 rounded-full border border-gray-200 bg-white text-xs font-bold text-gray-500 hover:text-gray-900 flex items-center gap-1.5 transition-all"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            {label("New Case", "Naya Case")}
          </button>
        </div>
      </div>

      {/* Honest Configuration Notice when GEMINI_API_KEY is missing */}
      {configState.checked && !configState.configured && (
        <div
          role="alert"
          data-testid="student-agent-config-error"
          className="bg-amber-50 border border-amber-200 rounded-3xl p-5 flex items-start gap-4 text-amber-900"
        >
          <AlertTriangle className="w-6 h-6 text-amber-600 shrink-0 mt-0.5" />
          <div className="space-y-1 text-sm">
            <p className="font-black">
              {label(
                "Gemini API Key Required on Server",
                "Server par Gemini API Key Darj Nahi Hai"
              )}
            </p>
            <p className="text-xs sm:text-sm text-amber-800 leading-relaxed">
              {configState.error}
            </p>
            <p className="text-xs text-amber-700 font-medium pt-1">
              {label(
                "While unconfigured, the live Student Rights AI Agent does not fabricate answers. You can still browse verified Education Rights guides in Legal Library, use Document Drafter templates, or search Legal Aid & NGOs.",
                "Jab tak key set nahi hoti, Student Rights AI Agent koi farzi jawab nahi dega. Aap ab bhi Legal Library mein Education Rights guides, Document Drafter templates, ya Legal Aid & NGOs istemal kar sakte hain."
              )}
            </p>
          </div>
        </div>
      )}

      {/* Optional University / Location Case Context Strip */}
      {showContextBar && (
        <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-4 grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="text-[10px] font-black uppercase tracking-widest text-gray-400 flex items-center gap-1.5 mb-1.5">
              <Building2 className="w-3 h-3" />
              {label("University / College / Board (Optional)", "University / College / Board (Ikhtiyari)")}
            </label>
            <input
              type="text"
              value={institutionInput}
              onChange={(e) => setInstitutionInput(e.target.value)}
              placeholder={label("e.g. University of Punjab, MUET, NUST", "maslan Punjab University, MUET, Karachi University")}
              className="w-full px-3.5 py-2.5 rounded-xl bg-gray-50 border border-gray-200 text-sm outline-none focus:border-[#01411C]"
              maxLength={140}
            />
          </div>
          <div>
            <label className="text-[10px] font-black uppercase tracking-widest text-gray-400 flex items-center gap-1.5 mb-1.5">
              <MapPin className="w-3 h-3" />
              {label("City / Province (Optional)", "Shehar / Sooba (Ikhtiyari)")}
            </label>
            <input
              type="text"
              value={locationInput}
              onChange={(e) => setLocationInput(e.target.value)}
              placeholder={label("e.g. Lahore, Punjab / Hyderabad, Sindh", "maslan Lahore, Punjab / Hyderabad, Sindh")}
              className="w-full px-3.5 py-2.5 rounded-xl bg-gray-50 border border-gray-200 text-sm outline-none focus:border-[#01411C]"
              maxLength={120}
            />
          </div>
        </div>
      )}

      {/* Main Split Workspace: Left Conversation, Right Case Understanding & Actions */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Conversation Column */}
        <div className="lg:col-span-8 bg-white rounded-[2rem] border border-gray-100 shadow-sm flex flex-col h-[640px]">
          {/* Messages */}
          <div
            ref={messagesContainerRef}
            className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-4"
          >
            {messages.map((m, idx) => (
              <motion.div
                key={idx}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.18 }}
                className={cn("flex", m.role === "user" ? "justify-end" : "justify-start")}
              >
                <div
                  className={cn(
                    "max-w-[90%] rounded-3xl px-5 py-4 text-sm leading-relaxed",
                    m.role === "user"
                      ? "bg-[#01411C] text-white rounded-br-lg"
                      : m.isError
                        ? "bg-red-50 border border-red-200 text-red-800 rounded-bl-lg"
                        : "bg-gray-50/80 border border-gray-100 text-gray-800 rounded-bl-lg"
                  )}
                >
                  {m.role === "user" ? (
                    <p className="whitespace-pre-wrap font-medium">{m.text}</p>
                  ) : m.isError ? (
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                      <div>
                        <p className="font-bold text-xs uppercase tracking-wider text-red-700 mb-1">
                          {m.errorCode === "GEMINI_NOT_CONFIGURED"
                            ? label("Configuration Required", "Configuration Darj Nahi")
                            : m.errorCode === "GEMINI_RATE_LIMITED"
                              ? label("Quota / Billing Limit (429)", "Quota / Billing Limit (429)")
                              : m.errorCode === "GEMINI_TEMPORARILY_UNAVAILABLE"
                                ? label("Temporary High Demand (503)", "Temporary High Demand (503)")
                                : label("Agent Request Error", "Request Error")}
                        </p>
                        <p className="text-sm">{m.text}</p>
                        {m.retryPrompt && (
                          <div className="mt-2.5 flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => handleRetryError(idx, m.retryPrompt!)}
                              disabled={isLoading}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white border border-red-200 hover:border-red-400 text-xs font-bold text-red-700 transition-all disabled:opacity-50"
                            >
                              <RotateCcw className="w-3.5 h-3.5" />
                              {label("Try Again", "Dobara Koshish Karein")}
                            </button>
                            {(m.errorCode === "GEMINI_TEMPORARILY_UNAVAILABLE" ||
                              m.errorCode === "GEMINI_RATE_LIMITED") &&
                              getRoute("chat") && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const chatRoute = getRoute("chat");
                                    if (chatRoute) onNavigate(chatRoute);
                                  }}
                                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white border border-gray-200 hover:border-[#01411C] text-xs font-bold text-[#01411C] transition-all"
                                >
                                  <Navigation className="w-3.5 h-3.5" />
                                  {label("Open Offline Legal Advisor", "Offline Legal Advisor Kholein")}
                                </button>
                              )}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <div className="markdown-body text-sm">
                        <MarkdownBody text={m.text} />
                      </div>

                      {/* Citation Advisory when any non-evidence provision appears */}
                      {m.citationWarning && (
                        <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
                          <span className="font-bold">{m.citationWarning.lead} </span>
                          {m.citationWarning.text}
                        </div>
                      )}

                      {/* Follow-up Clarifying Questions */}
                      {m.followUpQuestions && m.followUpQuestions.length > 0 && (
                        <div className="pt-2 border-t border-gray-200/70 space-y-2">
                          <p className="text-[10px] font-black uppercase tracking-widest text-gray-500 flex items-center gap-1.5">
                            <HelpCircle className="w-3.5 h-3.5 text-[#01411C]" />
                            {label(
                              "Follow-up questions to refine your case",
                              "Mazeed wazahat ke liye sawalat"
                            )}
                          </p>
                          <div className="flex flex-wrap gap-2">
                            {m.followUpQuestions.map((fq, fqi) => (
                              <button
                                key={fqi}
                                type="button"
                                onClick={() => handleFollowUpClick(fq)}
                                className="text-left px-3 py-2 rounded-2xl bg-white border border-gray-200 hover:border-[#01411C] hover:text-[#01411C] text-xs font-semibold text-gray-700 transition-all shadow-xs"
                              >
                                {fq}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}

                      {/* Navigation & Action Chips */}
                      {m.actions && m.actions.length > 0 && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {m.actions.map((route) => (
                            <button
                              key={route.id}
                              type="button"
                              onClick={() => onNavigate(route)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-[#01411C] text-white text-[11px] font-bold hover:opacity-90 transition-all"
                            >
                              <Navigation className="w-3 h-3" />
                              {label(route.labelEn, route.labelRoman)}
                            </button>
                          ))}
                        </div>
                      )}

                      {/* Verified RAG Sources */}
                      {showSources && m.sources && m.sources.length > 0 && (
                        <div className="pt-2 border-t border-gray-200/70 space-y-1.5">
                          <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">
                            {label("Verified Sources Used", "Tasdeeq-shuda Hawalay")}
                          </p>
                          {m.sources.map((s, si) => {
                            const ref = provisionLabel(s);
                            const heading = s.title || ref;
                            if (!heading) return null;
                            const libId = getLibrarySectionId(s.domain);
                            return (
                              <div
                                key={si}
                                className="text-[11px] text-gray-600 flex items-center gap-1.5 flex-wrap"
                              >
                                <ShieldCheck className="w-3.5 h-3.5 shrink-0 text-[#01411C]" />
                                <span className="font-semibold">{heading}</span>
                                {s.authority ? ` · ${s.authority}` : ""}
                                {s.title && ref ? ` · ${ref}` : ""}
                                {onOpenLibrary && libId && (
                                  <button
                                    type="button"
                                    onClick={() => onOpenLibrary(libId)}
                                    className="text-[#01411C] hover:underline font-bold inline-flex items-center gap-0.5 ml-1"
                                  >
                                    <BookOpen className="w-3 h-3" />
                                    {label("Library", "Library")}
                                  </button>
                                )}
                                {s.sourceURL && (
                                  <a
                                    href={s.sourceURL}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-[#01411C] hover:underline inline-flex items-center gap-0.5 ml-1 font-semibold"
                                  >
                                    {label("Official Source", "Official Link")}
                                    <ExternalLink className="w-3 h-3" />
                                  </a>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* Evidence Verdict Badge */}
                      {(() => {
                        const badge = evidenceBadge(
                          m.evidenceVerdict,
                          "legal",
                          (m.sources || []).length > 0
                        );
                        if (!badge) return null;
                        return (
                          <div className="pt-1">
                            <span
                              className={cn(
                                "text-[10px] font-bold rounded-full px-3 py-1 inline-flex items-center gap-1.5 border",
                                badge.grounded
                                  ? "text-emerald-700 bg-emerald-50 border-emerald-200"
                                  : "text-amber-700 bg-amber-50 border-amber-200"
                              )}
                            >
                              {badge.grounded ? (
                                <CheckCircle2 className="w-3 h-3" />
                              ) : (
                                <AlertTriangle className="w-3 h-3" />
                              )}
                              {badge.label}
                            </span>
                          </div>
                        );
                      })()}
                    </div>
                  )}
                </div>
              </motion.div>
            ))}

            {isLoading && (
              <div className="flex justify-start">
                <div className="bg-gray-50 border border-gray-100 rounded-3xl rounded-bl-lg px-5 py-3.5 flex items-center gap-2.5">
                  <Loader2 className="w-4 h-4 animate-spin text-[#01411C]" />
                  <span className="text-xs font-bold text-gray-500">
                    {label(
                      "Searching verified laws & analyzing your case with Gemini...",
                      "Verified qanoon talaash kar ke Gemini se case ka tajziya kiya ja raha hai..."
                    )}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Scenario Quick Starters */}
          <div className="px-4 sm:px-6 pt-2 pb-1 border-t border-gray-100 flex gap-2 overflow-x-auto no-scrollbar">
            {STUDENT_STARTERS.map((s, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => handleSendText(ur ? s.ur : rom ? s.roman : s.en)}
                disabled={isLoading}
                className="px-3 py-1.5 rounded-full bg-gray-50 border border-gray-200 text-[11px] font-bold text-gray-600 hover:border-[#01411C] hover:text-[#01411C] whitespace-nowrap shrink-0 transition-all disabled:opacity-50"
              >
                {ur ? s.labelUr : rom ? s.labelRoman : s.labelEn}
              </button>
            ))}
          </div>

          {/* Input Bar */}
          <div className="p-4 sm:p-5">
            <div className="flex items-center gap-2 bg-gray-50 border border-gray-200 rounded-full p-2 focus-within:bg-white focus-within:border-[#01411C] transition-all">
              <Sparkles className="w-4 h-4 text-[#01411C] ml-3 shrink-0" />
              <input
                ref={inputRef}
                type="text"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    handleSendText();
                  }
                }}
                placeholder={label(
                  "Describe your student rights issue (fee, exam, harassment, show-cause, hostel)...",
                  "Apna student rights masla likhein (fee, exam, harassment, show-cause, hostel)...",
                  "اپنا طلبہ حقوق کا مسئلہ بیان کریں (فیس، امتحان، ہراسانی، شو کاز، ہاسٹل)..."
                )}
                className="flex-1 text-sm font-medium bg-transparent outline-none placeholder:text-gray-400 py-1.5"
                maxLength={2000}
              />
              <button
                type="button"
                onClick={() => handleSendText()}
                disabled={!input.trim() || isLoading}
                aria-label={label("Send", "Bhejen")}
                className="w-10 h-10 rounded-full bg-[#01411C] text-white flex items-center justify-center disabled:opacity-40 hover:scale-105 active:scale-95 transition-all shrink-0"
              >
                <Send className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>

        {/* Right Panel: Case Understanding, Complaint Drafting & Legal Aid Navigation */}
        <div className="lg:col-span-4 space-y-5">
          {/* Case Understanding Summary */}
          <div className="bg-white rounded-[2rem] border border-gray-100 shadow-sm p-5 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="w-9 h-9 rounded-xl bg-[#01411C]/10 text-[#01411C] flex items-center justify-center">
                  <ClipboardList className="w-4 h-4" />
                </div>
                <h2 className="text-sm font-black text-gray-900">
                  {label("Case Understanding", "Case Ki Samajh")}
                </h2>
              </div>
              {latestSummary && (
                <span
                  className={cn(
                    "px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase border",
                    urgencyBadgeClass(latestSummary.urgency)
                  )}
                >
                  {latestSummary.urgency}
                </span>
              )}
            </div>

            {!latestSummary ? (
              <p className="text-xs text-gray-500 leading-relaxed">
                {label(
                  "Once you ask a question, the agent summarizes your issue, institution, missing facts, forums, and required documents here.",
                  "Jab aap sawal poochein ge to agent yahan aap ka masla, university, zaroori documents aur amli qadam mukhtasar taur par dikhaye ga."
                )}
              </p>
            ) : (
              <div className="space-y-3 text-xs">
                <div>
                  <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">
                    {latestSummary.issueCategory}
                  </p>
                  <p className="text-gray-800 font-medium mt-1 leading-relaxed">
                    {latestSummary.summary}
                  </p>
                </div>

                <div className="grid grid-cols-2 gap-2 pt-1">
                  <div className="p-2.5 rounded-xl bg-gray-50 border border-gray-100">
                    <p className="text-[10px] font-bold text-gray-400 uppercase">
                      {label("Institution", "Idara")}
                    </p>
                    <p className="font-semibold text-gray-800 mt-0.5">
                      {latestSummary.institution || label("Not specified", "Wazeh nahi")}
                    </p>
                  </div>
                  <div className="p-2.5 rounded-xl bg-gray-50 border border-gray-100">
                    <p className="text-[10px] font-bold text-gray-400 uppercase">
                      {label("Jurisdiction", "Ilaqa")}
                    </p>
                    <p className="font-semibold text-gray-800 mt-0.5">
                      {latestSummary.jurisdiction || "Pakistan"}
                    </p>
                  </div>
                </div>

                {latestSummary.applicableForums.length > 0 && (
                  <div>
                    <p className="text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1">
                      {label("Forums / Offices", "Forums / Daftars")}
                    </p>
                    <ul className="space-y-1 text-gray-700">
                      {latestSummary.applicableForums.map((f, i) => (
                        <li key={i} className="flex items-start gap-1.5">
                          <span className="text-[#01411C] font-bold">•</span>
                          <span>{f}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {latestSummary.documentsNeeded.length > 0 && (
                  <div>
                    <p className="text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1">
                      {label("Documents to Preserve", "Zaroori Dastawezat")}
                    </p>
                    <ul className="space-y-1 text-gray-700">
                      {latestSummary.documentsNeeded.map((d, i) => (
                        <li key={i} className="flex items-start gap-1.5">
                          <span className="text-[#01411C] font-bold">•</span>
                          <span>{d}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {latestSummary.missingFacts.length > 0 && (
                  <div className="p-3 rounded-2xl bg-amber-50/70 border border-amber-200/80">
                    <p className="text-[10px] font-black uppercase tracking-widest text-amber-800 mb-1">
                      {label("Missing Facts", "Mazeed Maloomat Jo Chahiye")}
                    </p>
                    <ul className="space-y-1 text-amber-900">
                      {latestSummary.missingFacts.map((mf, i) => (
                        <li key={i}>• {mf}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Complaint Drafting Card */}
          <div className="bg-white rounded-[2rem] border border-gray-100 shadow-sm p-5 space-y-3">
            <div className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-xl bg-emerald-50 text-[#01411C] flex items-center justify-center">
                <FileText className="w-4 h-4" />
              </div>
              <div>
                <h2 className="text-sm font-black text-gray-900">
                  {label("Complaint & Appeal Drafting", "Complaint / Appeal Drafting")}
                </h2>
              </div>
            </div>

            {latestDraftSuggestion?.needed && latestDraftSuggestion.requestText ? (
              <div className="space-y-3">
                <p className="text-xs font-bold text-gray-800">
                  {latestDraftSuggestion.title}
                </p>
                <p className="text-xs text-gray-600 bg-gray-50 p-3 rounded-2xl border border-gray-100 leading-relaxed">
                  {latestDraftSuggestion.requestText}
                </p>
                <div className="flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={() => handleGenerateComplaintDraft(latestDraftSuggestion)}
                    disabled={isDrafting}
                    className="w-full py-2.5 px-4 rounded-xl bg-[#01411C] text-white text-xs font-bold flex items-center justify-center gap-2 hover:opacity-95 disabled:opacity-50 transition-all"
                  >
                    {isDrafting ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <FileText className="w-3.5 h-3.5" />
                    )}
                    {label("Generate Formal Draft", "Formal Draft Tayyar Karen")}
                  </button>
                  <button
                    type="button"
                    onClick={() => onNavigate(getRoute("draft")!)}
                    className="w-full py-2 px-4 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-[#01411C] hover:text-[#01411C] transition-all"
                  >
                    {label("Open Document Drafter", "Document Drafter Kholen")}
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <p className="text-xs text-gray-500 leading-relaxed">
                  {label(
                    "Need a formal fee refund application, show-cause reply, exam appeal, or anti-harassment complaint? Describe your issue in the chat or open Academic templates.",
                    "Fee refund application, show-cause jawab, exam appeal ya harassment shikayat banwani ho to chat mein batayein ya Document Drafter kholein."
                  )}
                </p>
                <button
                  type="button"
                  onClick={() => onNavigate(getRoute("draft")!)}
                  className="w-full py-2.5 px-4 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-[#01411C] hover:text-[#01411C] transition-all flex items-center justify-center gap-1.5"
                >
                  <FileText className="w-3.5 h-3.5" />
                  {label("Open Academic & Legal Templates", "Academic & Legal Templates")}
                </button>
              </div>
            )}

            {draftError && (
              <p className="text-xs text-red-600 font-medium">{draftError}</p>
            )}
          </div>

          {/* Legal Aid & Support Navigation */}
          <div className="bg-white rounded-[2rem] border border-gray-100 shadow-sm p-5 space-y-2.5">
            <p className="text-[10px] font-black uppercase tracking-widest text-gray-400">
              {label("Relevant Help & Escalation", "Qanooni Madad Aur Raabta")}
            </p>
            <div className="grid grid-cols-1 gap-2">
              <button
                type="button"
                onClick={() =>
                  onOpenLegalAid ? onOpenLegalAid("aid") : onNavigate(getRoute("legalaid")!)
                }
                className="w-full px-3.5 py-2.5 rounded-xl bg-gray-50 hover:bg-emerald-50 border border-gray-100 hover:border-emerald-200 text-xs font-bold text-gray-700 flex items-center gap-2.5 transition-all"
              >
                <ShieldCheck className="w-4 h-4 text-[#01411C]" />
                {label("Legal Aid & Ombudsperson / NGOs", "Free Legal Aid & NGOs")}
              </button>
              <button
                type="button"
                onClick={() =>
                  onOpenLegalAid
                    ? onOpenLegalAid("directory")
                    : onNavigate(getRoute("lawyers")!)
                }
                className="w-full px-3.5 py-2.5 rounded-xl bg-gray-50 hover:bg-emerald-50 border border-gray-100 hover:border-emerald-200 text-xs font-bold text-gray-700 flex items-center gap-2.5 transition-all"
              >
                <Scale className="w-4 h-4 text-[#01411C]" />
                {label("Verified Lawyer Directory", "Verified Vakeel Directory")}
              </button>
              <button
                type="button"
                onClick={() =>
                  onOpenLegalAid ? onOpenLegalAid("aid") : onNavigate(getRoute("emergency")!)
                }
                className="w-full px-3.5 py-2.5 rounded-xl bg-red-50/60 hover:bg-red-50 border border-red-100 text-xs font-bold text-red-700 flex items-center gap-2.5 transition-all"
              >
                <PhoneCall className="w-4 h-4 text-red-600" />
                {label("Emergency & Cybercrime Helplines", "Emergency & FIA 1991 Helplines")}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Inline Generated Complaint Draft Preview */}
      {draftHtml && (
        <div className="bg-white rounded-[2rem] border border-gray-200 shadow-lg p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-gray-100 pb-4">
            <div>
              <h3 className="text-base font-black text-gray-900">
                {latestDraftSuggestion?.title ||
                  label("Generated Student Draft", "Tayyar Shuda Student Draft")}
              </h3>
              <p className="text-xs text-gray-500">
                {label(
                  "Review every [MISSING: ...] field carefully before submitting.",
                  "Jama karne se pehle har [MISSING: ...] khana durust maloomat se bharen."
                )}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleCopyDraft}
                className="px-3 py-1.5 rounded-xl border border-gray-200 text-xs font-bold text-gray-700 hover:border-[#01411C] flex items-center gap-1.5"
              >
                {copiedDraft ? (
                  <>
                    <Check className="w-3.5 h-3.5 text-emerald-600" />
                    {label("Copied", "Copy Ho Gaya")}
                  </>
                ) : (
                  <>
                    <Copy className="w-3.5 h-3.5" />
                    {label("Copy Text", "Copy")}
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleSaveDraft}
                disabled={savedDraft}
                className="px-3 py-1.5 rounded-xl bg-[#01411C] text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-60"
              >
                <Save className="w-3.5 h-3.5" />
                {savedDraft
                  ? label("Saved to Vault", "Vault Mein Save")
                  : label("Save to Vault", "Vault Mein Save Karen")}
              </button>
            </div>
          </div>

          {draftMissing.length > 0 && (
            <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
              <span className="font-bold">
                {label("Details to fill in before submission: ", "Jama se pehle bharne ki tafseel: ")}
              </span>
              {draftMissing.join(" · ")}
            </div>
          )}

          <div
            className="prose prose-sm max-w-none bg-gray-50/70 p-6 rounded-2xl border border-gray-100 overflow-x-auto"
            dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(draftHtml) }}
          />
        </div>
      )}
    </div>
  );
}
