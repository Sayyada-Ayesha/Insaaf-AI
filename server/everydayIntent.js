/**
 * Everyday-situation understanding.
 *
 * Retrieval matches words, not relationships, so "tenant … paise … wapis" and
 * "tenant 3 mahine se rent nahi de raha" look alike to it while they are opposite
 * disputes: in one the tenant owes money, in the other someone owes the tenant.
 * This module settles WHO OWES WHAT TO WHOM before anything is retrieved, and
 * reports ambiguity instead of letting a single party noun pick a legal topic.
 *
 * Detection reads the CURRENT question. Prior turns are consulted only for
 * already-given facts (city, duration) and to recognise a one-word answer to a
 * question this module just asked — otherwise our own clarification wording would
 * look like new facts and the loop would never end.
 *
 * Output prose is English or Roman Urdu only, per the product language contract.
 */

const norm = (s) => String(s || '')
  .replace(/[\p{P}\p{S}]/gu, ' ')
  // کرایہ دار (tenant) literally contains کرایہ (rent); fold the party word to the
  // transliteration already in PARTY so it cannot be read as the rent object too.
  .replace(/کرایہ ?دار/g, 'kirayedar')
  // …and fold the Roman spellings to the canonical party token, because "kiraye"
  // (the oblique of kiraya, used in "kiraye ki raqam") sits inside "kirayedar".
  .replace(/\b(?:kirayedar|kirayedaar|kiraayedar|kiraaydaar|kiraydaar|kiraydar|kiraya\s*daar|kiraya\s*dar|qirayedar|qiraydaar|kiryedar|kiraywar)\b/gi, 'tenant')
  .replace(/\s+/g, ' ')
  .trim()
  .toLowerCase();

const has = (t, terms) => terms.some(x => t.includes(x));
const wordCount = (t) => (t.match(/\S+/g) || []).length;

const PARTY = {
  tenant: ['tenant', 'tenent', 'kirayedar', 'کرایہ دار', 'کرایہدار', 'rehne wala', 'renter'],
  landlord: ['landlord', 'makaan malik', 'maqan malik', 'malik', 'مکانات', 'مالک', 'مکان مالک', 'house owner', 'property owner', 'malkin'],
  employer: ['employer', 'company', 'boss', 'office', 'روزگار', 'ملازمین'],
  employee: ['employee', 'naukar', 'worker', 'staff', 'ملازم', 'کارکن'],
  university: ['university', 'college', 'institute', 'school', 'hostel', 'یونیورسٹی', 'کالج', 'ہاسٹل'],
  student: ['student', 'talib ilm', 'shakirt', 'طالب علم', 'طالب', 'طالبہ'],
  teacher: ['teacher', 'professor', 'lecturer', 'instructor', 'ustad', 'استاد', 'ٹیچر', 'پروفیسر'],
  borrower: ['dost', 'yaar', 'chanedaar', 'relative', 'borrower', 'دوست', 'قرضدار'],
};

const OBJECT = {
  rent: ['rent', 'kiraya', 'kiraye', 'qiraya', 'qiraye', 'کرایہ', 'ماہوارہ', 'monthly rent'],
  deposit: ['deposit', 'security', 'advance', 'bedles', 'zamanat', 'ایڈوانس', 'سیکورٹی', 'سیکیورٹی', 'ضمانت', 'ڈپازٹ'],
  salary: ['salary', 'tankhwah', 'tankhwa', 'tankha', 'تنخواہ', 'مزدوری', 'wages'],
  fees: ['fee', 'fees', 'tuition', 'فیس', 'زلف'],
  loan: ['udhaar', 'udhar', 'qarz', 'loan', 'قرض', 'ادھار', 'borrow'],
  damage: ['damage', 'nuqsan', 'kharab', 'toot', 'tod di', 'نقصان', 'خراب'],
  product: ['product', 'defective', 'maal', 'saman', 'item', 'warranty', 'guarantee', 'khareeda',
    'dukan', 'dukandaar', 'shopkeeper', 'seller', 'سامان', 'خریدا', 'دکان', 'خراب مال'],
};

/**
 * Generic retail words. Everyday complaints about goods rarely say "product" — they
 * say the shop, the machine, the bill. Matched as whole words because the substring
 * form would read "restored" as "store" and turn a tenancy dispute into a consumer
 * one; detection must not be looser than the words the citizen actually used.
 */
const PRODUCT_WORDS = /\b(?:shop|shops|showroom|store|stores|dealer|agency|goods|machine|appliance|item|items|product|products|bill|bills|receipt|invoice|guarantee|warranty|defective|faulty|counterfeit|original|replaced?|repair(?:ed|ing)?|refund(?:ed|ing)?|exchange(?:d|ing)?|buy(?:s|ing)?|bought|sold|sell(?:s|ing)?|purchas(?:e|ed|ing))\b/i;

/** A house, flat or plot bought from a builder is a property matter, not a purchase of goods. */
const PROPERTY_PURCHASE = /\b(?:house|ghar|flat|apartment|plot|property|construction|builder|developer)\b/i;

/** "the money did not move" — stated in Roman Urdu, Urdu script or English. */
const WITHHELD = [
  'nahi de', 'nahin de', 'nh de', 'nhi de', 'na de', 'ni de', 'dena nahi', 'de nahi', 'deta nahi', 'deti nahi',
  'nahi di', 'nh di', 'nhi di', 'nahi dia', 'nhi dia', 'nahi diya', 'nhi diya', 'na di', 'nh dia',
  'نہیں دیا', 'نہیں دیے',
  'nahi derha', 'nh derha', 'nhi derha', 'nahi de raha', 'nh de raha', 'nhi de raha', 'nhi de rha', 'nahi de rha',
  'nahi de rahi', 'nh de rahi', 'nhi de rahi', 'nhi de rhi', 'nahi de rhi',
  'nahi kara', 'nh kara', 'nhi kara', 'nahi kar raha', 'nahi kar rahi', 'nh kar raha', 'nhi kar raha', 'nhi kr rha', 'nhi kar rha', 'nhi kr rhi', 'nhi kar rhi',
  'کر رہا', 'نہیں دے', 'نہیں دیتا',
  'refuse', 'refused', 'refusing', 'inkar', 'inakar', 'inkaar', 'deny', 'denies', 'hold kar', 'roke', 'rok raha',
  'nahi mil', 'nhi mil', 'mil nahi', 'nahi mili', 'nhi mili', 'nahi mila', 'nhi mila', 'baqi', 'baki',
  'unpaid', 'not pay', 'not paid', 'not returning', 'won t return', 'will not return',
  'نہیں دی', 'واپس نہیں', 'نہیں واپس', 'نہیں کیا', 'نہیں کر رہا', 'نہیں کر رہی', 'دینے سے انکار', 'انکار کر',
];
/** English retention verbs that signal withholding ONLY when paired with a financial object or money word. */
const HELD_BACK_RE = /\b(?:is|are|was|were|been)?\s*(?:keeping|kept|holding|withholding|withheld)\b/i;
const RETURNED = ['wapis', 'wapas', 'vaapas', 'wapass', 'return', 'refund', 'لौٹ', 'واپس', 'لوٹ'];
const MONEY_WORDS = ['paisa', 'paise', 'paison', 'raqam', 'rukam', 'amount', 'money', 'cash', 'پیسہ', 'پیسے', 'رقم'];

const VERB = {
  evict: ['khali', 'khaali', 'khala', 'nikal', 'evict', 'vacat', 'خالی', 'نکال'],
  suspend: ['suspend', 'suspension', 'معطل', 'تعلیق'],
  damage: ['damaged', 'damage', 'kar diya', 'kar di', 'kr diya', 'pohancha', 'broke', 'destroy',
    'کر دیا', 'کردیا', 'پہنچا', 'کر دے'],
  letter: ['sarkari khat', 'official letter', 'department ka letter', 'letter samajh', 'samajh nahi', 'samaj nahi', 'not understanding', 'سمجھ نہیں', 'سرکاری خط'],
};
const FORCED_EVICT_RE = /\b(?:kick(?:ing|ed)?|throw(?:ing|n)?|forc(?:e|ing|ed)|turn(?:ing|ed)?|push(?:ing|ed)?)\s+(?:me|us|my\s+family|the\s+tenant|tenant|tenants)?\s*out\b|\b(?:asking|telling|forcing)\s+(?:me|us)\s+to\s+(?:vacate|leave)\b|\b(?:ghar|makaan?|flat)\s+se\s+nikal/i;
const TENANT_REFUSING_LEAVE_RE = /\btenant\b[^.]{0,45}\b(?:not\s+vacat\w*|refus\w*\s+to\s+(?:vacate|leave)|won\s*t\s+(?:vacate|leave)|will\s+not\s+(?:vacate|leave)|not\s+leaving|khali\s+(?:nahi|nhi|na)\b|nahi\s+khali|nhi\s+khali)\b/i;
const TENANT_STAY_VERB_RE = /\b(?:not\s+leaving|refus\w*\s+to\s+leave|won\s*t\s+leave|will\s+not\s+leave)\b/i;
/** Explicit receipt/service of a legal notice — never fires on "without notice", "bina notice", "never signed a notice", or "notice period". */
const NOTICE_RECEIVED_RE = /\b(?:received|got|served(?:\s+with)?|sent\s+(?:me|us)|has\s+sent|mila|mili|aaya|aya|bheja|bheji|aa\s+gaya|aagaya)\b[^.]{0,40}\b(?:legal\s+|eviction\s+|termination\s+|demand\s+)?notice\b|\b(?:legal\s+|eviction\s+|termination\s+|demand\s+)?notice\b[^.]{0,35}\b(?:received|got|served|serve(?:\s+hua|\s+hui)?|mila|mili|aaya|aya|bheja|bheji|reply|respond|jawab)\b|(?:قانونی\s*)?نوٹس\s*(?:ملا|آیا|موصول|بھیجا)/i;
const NOTICE_ABSENCE_ONLY_RE = /\b(?:without|no|never\s+(?:signed|gave|given|served|received)|bina|baghair|bagair)\s+(?:any\s+|a\s+|prior\s+|written\s+)?(?:show[- ]?cause\s+|legal\s+)?notice\b|\bnotice\s+period\b|\bshow[- ]?cause\s+notice\b/i;

const PLACE = /\b(pakistan|punjab|sindh|balochistan|khyber pakhtunkhwa|kpk|islamabad|ict|hyderabad|karachi|lahore|multan|rawalpindi|faisalabad|gujranwala|sargodha|sukkur|larkana|abbottabad|peshawar|quetta|zhob|mardan|bahawalpur|khairpur|navabshah|mirpur|kotli|bagh|sudhanoti|gilgit|baltistan|azad kashmir|muzaffarabad)\b/i;
const EXPLICIT_CITY_RE = /\b(islamabad|hyderabad|karachi|lahore|multan|rawalpindi|faisalabad|gujranwala|sargodha|sukkur|larkana|abbottabad|peshawar|quetta|zhob|mardan|bahawalpur|khairpur|navabshah|mirpur|kotli|bagh|sudhanoti|gilgit|muzaffarabad)\b/i;

function withExplicitCity(phrase, text) {
  if (!phrase) return phrase;
  const m = EXPLICIT_CITY_RE.exec(String(text || ''));
  if (!m) return phrase;
  const city = m[1].toLowerCase();
  return phrase.toLowerCase().includes(city) ? phrase : `${phrase} ${city}`;
}

const SITUATION_SLOTS = {
  rent_arrears: { object: 'rent', payer: 'tenant', payee: 'landlord', label: { en: 'the tenant is not paying you rent', roman: 'tenant aap ko kiraya nahi de raha', ur: 'کرایہ دار آپ کو کرایہ نہیں دے رہا' } },
  deposit_return: { object: 'deposit', payer: 'landlord', payee: 'tenant', label: { en: 'someone is holding your security / advance money and will not return it', roman: 'kisi ne aapki security / advance ki raqam wapas nahi ki', ur: 'کسی نے آپ کی سیکورٹی / ایڈوانس کی رقم واپس نہیں کی' } },
  loan_return: { object: 'loan', payer: 'borrower', payee: 'lender', label: { en: 'someone borrowed money from you and will not return it', roman: 'kisi ne aap se udhaar liye paise wapas nahi kiye', ur: 'کسی نے آپ سے اُدھار لیے پیسے واپس نہیں کیے' } },
  salary_unpaid: { object: 'salary', payer: 'employer', payee: 'employee', label: { en: 'your employer has not paid your salary', roman: 'aap ke employer ne salary nahi di', ur: 'آپ کے مالک/کمپنی نے تنخواہ نہیں دی' } },
  fee_refund: { object: 'fees', payer: 'institution', payee: 'student', label: { en: 'the university or college is not refunding your fees', roman: 'university aap ki fees refund nahi kar rahi', ur: 'یونیورسٹی یا کالج آپ کی فیس واپس نہیں کر رہا' } },
  property_damage: { object: 'damage', payer: 'tenant', payee: 'landlord', label: { en: 'rented property was damaged', roman: 'kiraye ki property nuqsan pohanchaya gaya', ur: 'کرائے کی جائیداد کو نقصان پہنچایا گیا' } },
  defective_product: { object: 'product', payer: 'seller', payee: 'buyer', label: { en: 'a shop or company sold you something defective and will not refund or replace it', roman: 'kisi ne aap ko kharab saman becha aur paisa wapas ya tabdeeli nahi kar raha', ur: 'کسی دکان یا کمپنی نے آپ کو خراب سامان بیچا اور پیسے واپس یا تبدیلی نہیں کر رہا' } },
  forced_eviction: { object: null, payer: 'landlord', payee: 'tenant', label: { en: 'the landlord is forcing you to vacate', roman: 'landlord aap ko ghar khali karne par majboor kar raha hai', ur: 'مالک مکان آپ کو گھر خالی کرنے پر مجبور کر رہا ہے' } },
  tenant_not_vacating: { object: null, payer: 'tenant', payee: 'landlord', label: { en: 'your tenant is refusing to vacate the property', roman: 'aap ka kirayedar ghar khali nahi kar raha', ur: 'آپ کا کرایہ دار مکان خالی نہیں کر رہا' } },
  unfair_suspension: { object: null, payer: 'institution', payee: 'student', label: { en: 'a suspension order', roman: 'taliq (suspension) ka order', ur: 'معطلی (suspension) کا حکم' } },
  academic_grievance: { object: null, payer: 'institution', payee: 'student', label: { en: 'an academic marking, failing, or teacher grievance', roman: 'teacher ya examination marking / fail karne ka grievance', ur: 'استاد یا امتحانی مارکنگ / فیل کرنے کی شکایت' } },
  school_academic_grievance: { object: null, payer: 'institution', payee: 'student', label: { en: 'a school-level teacher or marking complaint', roman: 'school ke teacher ya marking ki shikayat', ur: 'اسکول کے استاد یا مارکنگ کی شکایت' } },
  school_college_grievance: { object: null, payer: 'institution', payee: 'student', label: { en: 'a school or college / BISE examination complaint', roman: 'school ya college / BISE exam ka mamla', ur: 'اسکول یا کالج / بورڈ امتحان کا معاملہ' } },
  university_grievance: { object: null, payer: 'institution', payee: 'student', label: { en: 'a public or private university examination or grievance matter', roman: 'public ya private university ka exam ya grievance mamla', ur: 'سرکاری یا نجی یونیورسٹی کا امتحانی یا شکایت کا معاملہ' } },
  legal_notice_received: { object: null, payer: null, payee: null, label: { en: 'a legal notice you received', roman: 'aap ko mila qanooni notice', ur: 'آپ کو ملنے والا قانونی نوٹس' } },
  official_letter_unclear: { object: null, payer: null, payee: null, label: { en: 'an official letter you want explained', roman: 'sarkari khat jiska matlab chahiye', ur: 'سرکاری خط جس کا مطلب چاہیے' } },
  fir_refusal: { object: null, payer: null, payee: null, label: { en: 'the police refusing to register an FIR', roman: 'police ka FIR darj karne se inkar', ur: 'پولیس کا ایف آئی آر درج کرنے سے انکار' } },
  illegal_dispossession: { object: null, payer: null, payee: null, label: { en: 'illegal dispossession or land grabbing / property qabza', roman: 'zameen ya jaidad par qabza ya be-dakhal karna', ur: 'زمین یا جائیداد پر ناجائز قبضہ یا بے دخلی' } },
  bank_fraud_deduction: { object: null, payer: 'bank', payee: 'account_holder', label: { en: 'unauthorized bank deduction or ATM card debit', roman: 'bank account se paise katna ya unauthorized deduction', ur: 'بینک اکاؤنٹ سے غیر مجاز کٹوتی یا فراڈ' } },
  admission_cancellation: { object: null, payer: 'university', payee: 'student', label: { en: 'university or college admission cancellation', roman: 'university ya college dakhla (admission) mansookh karna', ur: 'یونیورسٹی یا کالج کی طرف سے داخلہ منسوخ کرنا' } },
};

/** Canonical English phrasing: what to search when the situation IS resolved. */
const RETRIEVAL_PHRASE = {
  rent_arrears: 'tenant not paying rent arrears recovery landlord rent act procedure',
  deposit_return: 'landlord refusing to return security deposit advance money tenant claim',
  loan_return: 'borrower refusing to return borrowed money recovery civil suit promissory',
  salary_unpaid: 'employer not paying salary unpaid wages recovery labour law',
  fee_refund: 'university college refusing fee refund student rules',
  property_damage: 'tenant damaged rented property landlord claim compensation eviction',
  defective_product: 'defective goods seller refusing refund replacement consumer protection court complaint',
  forced_eviction: 'landlord asking tenant to vacate forced eviction notice rent tribunal',
  tenant_not_vacating: 'landlord eviction petition tenant refusing to vacate notice to quit Rent Controller Rent Tribunal rent act procedure',
  unfair_suspension: 'suspension of student or employee inquiry procedure rules',
  academic_grievance: 'university examination rules rechecking re-evaluation student grievance redressal grading dispute appeal Controller of Examinations',
  school_academic_grievance: 'student examination rights school BISE board rechecking appeal grievance',
  legal_notice_received: 'legal notice received how to reply within notice period',
  official_letter_unclear: 'understanding an official government letter or notice',
  fir_refusal: 'police refusing to register FIR complaint under section 154 CrPC petition under section 22A 22B ex-officio justice of peace Sessions Judge',
  illegal_dispossession: 'property land ownership possession occupation dispute facts and records',
  bank_fraud_deduction: 'unauthorized bank account deduction ATM card fraud complaint to bank Banking Mohtasib Ombudsman State Bank',
  admission_cancellation: 'university college admission cancellation student appeal syndicate ombudsman writ petition high court',
};

function partiesIn(t) {
  return Object.entries(PARTY).filter(([ , terms]) => has(t, terms)).map(([p]) => p);
}
function objectsIn(t) {
  const found = Object.entries(OBJECT).filter(([ , terms]) => has(t, terms)).map(([o]) => o);
  if (PRODUCT_WORDS.test(t) && !found.includes('product')) found.push('product');
  return found;
}

const SITUATION_BY_OBJECT = {
  rent: 'rent_arrears', deposit: 'deposit_return', loan: 'loan_return',
  salary: 'salary_unpaid', fees: 'fee_refund', damage: 'property_damage', product: 'defective_product',
};

/**
 * @param {string} userQuery the current question
 * @param {string} priorUserText previous USER turns only (facts already given)
 * @param {string} priorAssistantText previous assistant turns (used only to detect
 *        that this short reply is answering our own either-or question)
 */
export function resolveEverydayIntent(userQuery, priorUserText = '', priorAssistantText = '') {
  const q = norm(userQuery);
  const priorUser = norm(priorUserText);
  const priorAssistant = norm(priorAssistantText);
  const all = `${q} ${priorUser}`;

  const rawParties = partiesIn(all);
  const objects = objectsIn(q);
  // In Roman Urdu, "malik" paired with salary/tankhwa (and no house/rent cue)
  // means employer/boss, not landlord. Bare "malik" alone stays landlord/ambiguous.
  const parties = (objects.includes('salary') && rawParties.includes('landlord')
    && !/\b(landlord|makaan\s+malik|maqan\s+malik|house\s+owner|property\s+owner|rent|kiraya|kiraye)\b/i.test(all)
    && !/مکان\s*مالک/.test(all))
    ? [...new Set(rawParties.map(p => (p === 'landlord' ? 'employer' : p)))]
    : rawParties;
  const askedClarification = /(kis cheez ke hain|what is the money for|ya \u06a9\u06cc|kiraya, security|school, college ya university|school, college, or university)/i.test(priorAssistant)
    || has(priorAssistant, RETURNED) && has(priorAssistant, WITHHELD);

  const base = {
    situation: null, ambiguous: false, unknownObject: false, candidates: [], parties, objects,
    cityGiven: PLACE.test(all), amountGiven: /\d|teen|tin|do\b|ek mahina|char|panch|six|month|mahina/.test(all),
    retrievalQuery: null,
  };
  const resolveWith = (situation, phrase = RETRIEVAL_PHRASE[situation]) => ({
    ...base,
    situation,
    retrievalQuery: withExplicitCity(phrase, q),
  });

  // Education / academic marking / deliberate failing / teacher misconduct
  // grievance detection (checked before money/notice branches so words like
  // "without notice" on a withheld result or "nahi de raha" on marks never
  // fall into rent/deposit/loan disambiguation). Harassment remains handled by
  // OFFENCE_CONTEXT / harassment pipelines.
  const EDU_ACTOR_RE = /\b(?:teacher\w*|professor\w*|lecturer\w*|instructor\w*|ustad|universit(?:y|ies)|colleges?|schools?|students?|hec|bise|examiner\w*|faculty)\b|(?:استاد|ٹیچر|پروفیسر|یونیورسٹی|کالج|اسکول|طالب\s*علم)/i;
  const EDU_GRIEVANCE_RE = /\b(?:fail(?:ing|ed|s)?|unfair\s+(?:mark\w*|grad\w*|fail\w*|check\w*|evaluat\w*)|recheck\w*|re[\s-]?evaluat\w*|mark(?:s|ing)|grad(?:e|es|ing)|result\s+(?:withh(?:e|o)ld|rok\w*|stop\w*|delay\w*)|(?:withh(?:e|o)ld|rok\w*)\s+(?:my\s+|the\s+)?(?:semester\s+|exam\s+)?result|personal\s+(?:grudge|dushmani|bias|revenge|retaliat\w*)|dushmani|guss[ae]|jaan\s*boojh|jan\s*bujh|deliberat\w*\s+fail\w*|discriminat\w*|academic\s+misconduct)\b|(?:فیل|نمبر|مارکنگ|نتیجہ\s*روک|ری\s*چیکنگ|جان\s*بوجھ|ذاتی\s*دشمنی)/i;
  const HARASSMENT_CUE_RE = /\b(?:harass\w*|molest\w*|stalk\w*|sexual|blackmail\w*|extort\w*|threat\w*)\b|(?:ہراس|ہراسانی|بلیک\s*میل|دھمکی)/i;
  if (EDU_ACTOR_RE.test(all) && EDU_GRIEVANCE_RE.test(all) && !HARASSMENT_CUE_RE.test(q) && !objects.includes('fees') && !objects.includes('salary')) {
    const isUniversity = /\b(?:universit(?:y|ies)|professor\w*|lecturer\w*|hec|semester|cgpa|gpa|undergraduate|postgraduate|mphil|phd|bs\b|ms\b|syndicate|vice[\s-]?chancellor|controller\s+of\s+examinations)\b|یونیورسٹی|جامعہ/i.test(all);
    const isSchool = /\b(?:schools?|primary\s+school|high\s+school|matric|class\s+[1-9]|grade\s+[1-9]|my\s+child|mera\s+bacha|meri\s+bachi)\b|اسکول/i.test(all);
    const isCollege = /\b(?:colleges?|intermediate|fsc|fa\b|ics|hssc|bise|board\s+exam)\b|کالج/i.test(all);
    const institutionLevel = isUniversity ? 'university' : (isSchool ? 'school' : (isCollege ? 'college' : null));
    const sector = /\bprivate\b/i.test(all) ? 'private' : (/\b(?:public|government|govt|sarkari)\b/i.test(all) ? 'public' : null);
    const issueType = /\b(?:withh(?:e|o)ld|rok\w*)\b[^.]{0,30}\bresult\b|\bresult\b[^.]{0,30}\b(?:withh(?:e|o)ld|rok\w*)\b/i.test(all)
      ? 'result_withheld'
      : (/\b(?:recheck\w*|re[\s-]?evaluat\w*)\b/i.test(all) && !/\b(?:dushmani|guss[ae]|grudge|discriminat\w*|retaliat\w*|deliberat\w*|jaan\s*boojh|jan\s*bujh|unfair\w*\s+fail)\b/i.test(all))
        ? 'rechecking'
        : (/\b(?:dushmani|guss[ae]|grudge|discriminat\w*|retaliat\w*|bias|deliberat\w*|jaan\s*boojh|jan\s*bujh)\b/i.test(all)
          ? 'retaliation_discrimination'
          : 'unfair_marking');
    const eduMeta = { institutionLevel, sector, issueType };
    if (!institutionLevel) {
      return {
        ...base,
        ambiguous: true,
        unknownObject: false,
        candidates: ['school_college_grievance', 'university_grievance'],
        situation: null,
        educationGrievance: eduMeta,
        retrievalQuery: withExplicitCity(RETRIEVAL_PHRASE.academic_grievance, q),
      };
    }
    if (institutionLevel === 'school') {
      return {
        ...resolveWith('school_academic_grievance', RETRIEVAL_PHRASE.school_academic_grievance),
        educationGrievance: eduMeta,
      };
    }
    const phrase = issueType === 'result_withheld'
      ? 'university examination result withheld show-cause notice due process disciplinary proceedings appeal grievance redressal Controller of Examinations'
      : (issueType === 'rechecking'
        ? 'university examination rules rechecking re-evaluation answer scripts marks Controller of Examinations'
        : 'university examination grievance redressal appeal unfair marking grading dispute rechecking re-evaluation Controller of Examinations Dean Vice-Chancellor');
    return {
      ...resolveWith('academic_grievance', phrase),
      educationGrievance: eduMeta,
    };
  }

  // A demand for money made as a threat is a cyber offence, not a rent, salary
  // or loan dispute. "Mujhe blackmail kar raha hai, paise maang raha hai" was
  // read as an everyday money complaint and the citizen was asked whether the
  // money was rent, a deposit or a loan — in English, on an Urdu question —
  // while the blackmail records never got a chance to answer.
  const OFFENCE_CONTEXT = /\b(?:blackmail\w*|extort\w*|threat\w*|harass\w*|stalk\w*|intimidat\w*|impersonat\w*|tasveer\w*|tasvir\w*|private\s+(?:photo|picture|image|video)s?|intimate\s+(?:photo|picture|image|video)s?)\b|(?:بلیک\s*میل|دھمکی|ہراسانی|تصاویر|بے\s*اجازت)/i;
  const DISPOSSESSION = /\b(?:qabza|kabza|illegal\s+possession|dispossess\w*|land\s*grab\w*|property\s*grab\w*|zabardasti\s*qabza)\b|(?:قبضہ|ناجائز\s*قبضہ|بے\s*دھکل|بے\s*دخلی)/i;
  const PROPERTY_CONTEXT = /\b(?:land|plot|property|real\s+estate|boundary|fence|neighbou?r|yard|house|zameen|jaidad|qabza|kabza)\b|(?:زمین|جائیداد|حد\s*بندی|باڑ|پڑوسی|قبضہ)/i;
  const PROPERTY_ACTION = /\b(?:encroach\w*|trespass\w*|boundary|fence|cross(?:ed|es)?\s+(?:into|over)|take\s+possession|took\s+over|taken\s+over|occup\w*|threat\w*|dispossess\w*|lock\w*\s+(?:me|us)\s+out|enter\w*[^.!?]{0,40}without\s+permission|walk\w*\s+across)\b|(?:تجاوز|دھمکی|قبضہ|بے\s*دخلی)/i;
  const propertyPossessionCue = DISPOSSESSION.test(q) || (PROPERTY_CONTEXT.test(q) && PROPERTY_ACTION.test(q));
  if (OFFENCE_CONTEXT.test(q) && !propertyPossessionCue) return base;

  // Family maintenance / matrimonial disputes belong to Family Law, never the
  // rent/deposit/loan money disambiguator ("Shohar kharcha nahi deta").
  const FAMILY_CONTEXT = /\b(?:shohar|shauhar|husband|biwi|wife|kharcha|nafaqa|nafqa|maintenance|khula|talaq|talaaq|divorce|custody|hizanat|dowry|jahez)\b|(?:شوہر|بیوی|خرچہ|نفقہ|خلع|طلاق|حضانت)/i;
  if (FAMILY_CONTEXT.test(q)) return base;

  // Police/FIR/challan complaints without a financial dispute object belong to
  // criminal/traffic pipelines, not the everyday money disambiguator.
  const POLICE_CONTEXT = /\b(?:police|fir|thana|thane|sho|challan)\b|(?:پولیس|ایف\s*آئی\s*آر|تھانہ)/i;

  // FIR refusal must name an FIR; a refusal about another police complaint
  // stays on the generic criminal-complaint path.
  const POLICE_FIR = /\b(?:fir|f\.i\.r|thana|thaney?|police|sho|chowki|police\s*station)\b|(?:ایف\s*آئی\s*آر|تھانہ|پولیس|ایس\s*ایچ\s*او)/i;
  const FIR_CONTEXT = /\b(?:fir|f\.i\.r|first information report)\b|(?:ایف\s*آئی\s*آر)/i;
  const FIR_REFUSE = /\b(?:register|darj|kati?|likh\w*|karwana|karwani|karna|lodge|file)\b.*\b(?:nahi|nh|na|refus\w*|inkar|inakar|den\w*)\b|\b(?:nahi|nh|na|refus\w*|inkar|inakar|den\w*)\b.*\b(?:register|darj|kati?|likh\w*|karwana|karwani|karna|lodge|file)\b|(?:نہیں\s*(?:کر\s*رہی|درج|کاٹ|لکھ)|درج\s*نہیں|کاٹ\s*نہیں|ایف\s*آئی\s*آر[^.!?]{0,60}(?:انکار|منع)|(?:انکار|منع)[^.!?]{0,60}ایف\s*آئی\s*آر)/i;
  if (FIR_CONTEXT.test(q) && POLICE_FIR.test(q) && FIR_REFUSE.test(q)) {
    return { ...base, situation: 'fir_refusal', retrievalQuery: RETRIEVAL_PHRASE.fir_refusal };
  }
  if (POLICE_CONTEXT.test(q) && !objects.length) return base;

  // Property-possession disputes need facts before a specific route can be
  // selected; keep the retrieval cue neutral rather than presuming a statute.
  if (propertyPossessionCue) {
    return { ...base, situation: 'illegal_dispossession', retrievalQuery: RETRIEVAL_PHRASE.illegal_dispossession };
  }

  // A disputed bank transaction
  const BANK_INSTITUTION = /\b(?:bank|banking|atm|account|khata)\b|(?:بینک|اے\s*ٹی\s*ایم|اکاؤنٹ|کھاتہ)/i;
  const BANK_DEDUCTION = /\b(?:kat\b|kaat|katwaya|kat gaye|kat gye|kat liye|deduct\w*|debit\w*|cut\b|withdr[ae]w\w*|fraud|unauthori[sz]ed|chargeback)\b|(?:کٹوتی|کٹ\s*(?:گئے|لیے|گیا|لی)|رقم\s*کٹ)/i;
  if (BANK_INSTITUTION.test(q) && BANK_DEDUCTION.test(q)) {
    return { ...base, situation: 'bank_fraud_deduction', retrievalQuery: RETRIEVAL_PHRASE.bank_fraud_deduction };
  }

  // Admission cancellation (yield to fee_refund when the citizen is asking about unpaid/refused fee refund)
  const hasFeeRefundCue = objects.includes('fees') && (has(q, RETURNED) || has(q, WITHHELD) || HELD_BACK_RE.test(q));
  const ADMISSION_CANCELLATION = /\b(?:admission|dakhla|daakhla|dakhela)\b.*\b(?:cancel\w*|mansookh|mansukh|radd|khatam|reject\w*)\b|\b(?:cancel\w*|mansookh|mansukh|radd|khatam|reject\w*)\b.*\b(?:admission|dakhla|daakhla|dakhela)\b|(?:داخلہ\s*منسوخ|منسوخ\s*کر|داخلہ\s*رد)/i;
  if (!hasFeeRefundCue && (parties.includes('university') || parties.includes('student') || /\b(?:university|college|school|dakhla|daakhla|dakhela|admission)\b/i.test(q) || /(?:یونیورسٹی|کالج|داخلہ)/.test(q)) && ADMISSION_CANCELLATION.test(q)) {
    return { ...base, situation: 'admission_cancellation', retrievalQuery: RETRIEVAL_PHRASE.admission_cancellation };
  }

  // A one-word answer to our own either-or question resolves the dispute; the
  // object alone carries the direction, so it must not be re-asked.
  if (objects.length === 1 && wordCount(q) <= 5 && askedClarification) {
    const s = SITUATION_BY_OBJECT[objects[0]];
    if (s) return resolveWith(s);
  }

  // A tenant who will not leave is the LANDLORD's problem, not an eviction
  // threat against the citizen. "Mera kiraydaar ghar khali nhi kr rha" also
  // contains "nhi … rha", which the money-complaint vocabulary reads as a
  // refusal to pay, so this must be settled before that branch runs. Who
  // possesses the other party (or names the tenant refusing to vacate) decides
  // the direction. When unpaid rent is ALSO stated, preserve rent arrears in
  // retrievalQuery so neither fact is discarded.
  // ASCII alternatives use \b; the Urdu-script ones cannot, because JS treats
  // those letters as non-word characters and a leading \b would never match.
  const ownsTenant = /\b(?:my|mera|meri|mere|mery|apna|apni|hamara)\s+(?:tenant|renter)\b/i.test(q)
    || /(?:میرا|میری|میرے|اپنا|اپنی)\s*(?:tenant|کرایہ\s*دار)/.test(q);
  const tenantRefusingVacate = (ownsTenant && (has(q, VERB.evict) || TENANT_STAY_VERB_RE.test(q)))
    || (TENANT_REFUSING_LEAVE_RE.test(q) && !FORCED_EVICT_RE.test(q));
  if (tenantRefusingVacate) {
    const phrase = objects.includes('rent')
      ? 'landlord eviction petition tenant not paying rent arrears refusing to vacate notice to quit Rent Controller Rent Tribunal rent act procedure'
      : RETRIEVAL_PHRASE.tenant_not_vacating;
    return resolveWith('tenant_not_vacating', phrase);
  }

  // Explicit receipt of a legal notice (checked before absence phrases so a
  // query mentioning BOTH a received notice and an alleged insufficient notice
  // period still preserves the received-notice fact without judging validity).
  const receivedNotice = NOTICE_RECEIVED_RE.test(q);
  const noticeAbsenceOnly = !receivedNotice && NOTICE_ABSENCE_ONLY_RE.test(q);

  const withheld = has(q, WITHHELD);
  const returned = has(q, RETURNED);
  const moneyWord = has(q, MONEY_WORDS);
  const hasFinancialObject = objects.some(o => o !== 'product' && o !== 'damage');
  const heldBack = HELD_BACK_RE.test(q) && (hasFinancialObject || moneyWord);
  const hasMoneyOrFinanceParty = moneyWord || objects.length > 0
    || parties.includes('tenant') || parties.includes('landlord') || parties.includes('borrower');
  const isMoneyComplaint = (withheld && hasMoneyOrFinanceParty)
    || heldBack
    || (returned && hasMoneyOrFinanceParty)
    || (moneyWord && objects.length > 0);

  if (!isMoneyComplaint) {
    // Non-money everyday situations.
    if (receivedNotice) return resolveWith('legal_notice_received');
    if (FORCED_EVICT_RE.test(q) || has(q, VERB.evict)) return resolveWith('forced_eviction');
    if (has(q, VERB.suspend)) return resolveWith('unfair_suspension');
    if (has(q, VERB.letter)) return resolveWith('official_letter_unclear');
    if (noticeAbsenceOnly) return base;
    if (objects.includes('damage') && has(q, VERB.damage)) {
      return resolveWith('property_damage');
    }
    // A bare party noun is not a dispute. "tenant" alone is as likely to mean the
    // landlord is holding the deposit as the tenant is withholding rent, so it reports
    // ambiguity instead of letting retrieval pick whichever rent record it matches.
    const partyOnlyMoney = !objects.length && wordCount(q) <= 4
      && (parties.includes('tenant') || parties.includes('landlord') || parties.includes('borrower'));
    if (partyOnlyMoney) {
      const candidates = (parties.includes('tenant') || parties.includes('landlord'))
        ? ['rent_arrears', 'deposit_return'] : ['loan_return'];
      if (candidates.length > 1) return { ...base, ambiguous: true, candidates, situation: null };
    }
    return base;
  }

  const tenantSide = parties.includes('tenant');
  const ownerSide = parties.includes('landlord') || parties.includes('employer');

  // Salary and fees name their own payer, so they are never direction-ambiguous.
  if (objects.includes('salary')) return resolveWith('salary_unpaid');
  if (objects.includes('fees') && (returned || withheld || heldBack)) return resolveWith('fee_refund');
  // A shop taken on rent is a tenancy matter, not a consumer one: the goods reading
  // is only taken when nothing in the question links them to a rent relationship.
  if (objects.includes('product') && !objects.includes('rent')
    && !parties.includes('tenant') && !parties.includes('landlord')
    && !PROPERTY_PURCHASE.test(q)) {
    return resolveWith('defective_product');
  }
  if (objects.includes('deposit')) return resolveWith('deposit_return');
  if (objects.includes('loan')) return resolveWith('loan_return');
  // Rent is arrears only while it is unpaid. "malik kiraye ki raqam wapas nahi de
  // raha" names rent but asks for money back, so the holding party decides: rent
  // being RETURNED to the citizen is advance in the owner's hands, not arrears.
  if (objects.includes('rent') && returned && !tenantSide && ownerSide) {
    return resolveWith('deposit_return');
  }
  if (objects.includes('rent')) return resolveWith('rent_arrears');

  // No object named: the party is what types the money, and a bare refusal is not a
  // party. Nothing here may answer for a fact the citizen did not state.
  const landlordSide = parties.includes('landlord');
  const candidates = [];
  let unknownObject = false;
  if (tenantSide || landlordSide) candidates.push('rent_arrears', 'deposit_return');
  else if (parties.includes('borrower')) {
    return resolveWith('loan_return');
  } else {
    candidates.push('loan_return', 'deposit_return', 'rent_arrears');
    unknownObject = true;
  }
  if (returned && !withheld && tenantSide) return resolveWith('deposit_return');
  if (withheld && !returned && tenantSide && !/\btenant\s+ko\b/i.test(q)) return resolveWith('rent_arrears');
  return { ...base, ambiguous: true, unknownObject, candidates, situation: null };
}

/**
 * The single question that changes the answer, in words an ordinary reader uses.
 * @returns {string|null} null when nothing needs clarifying.
 */
export function everydayClarification(resolved, activeLang = 'en') {
  if (!resolved || !resolved.ambiguous || resolved.candidates.length < 2) return null;
  const roman = activeLang === 'roman_urdu';
  const urdu = activeLang === 'ur';
  if (resolved.educationGrievance && !resolved.educationGrievance.institutionLevel) {
    if (urdu) {
      return 'میں آپ کا معاملہ سمجھ گیا: آپ استاد کی جانب سے جان بوجھ کر فیل کرنے یا غیر منصفانہ مارکنگ کے بارے میں پوچھ رہے ہیں۔ درست شکایت کا فورم اور طریقۂ کار تعلیمی ادارے کی سطح کے مطابق مختلف ہوتا ہے (اسکول، کالج/بورڈ امتحان، یا سرکاری/نجی یونیورسٹی)، اس لیے میں اندازے سے کوئی قانون یا مدت نہیں بتاؤں گا۔\n\nبراہِ کرم صرف یہ وضاحت کر دیں:\n1. کیا یہ معاملہ **اسکول**، **کالج / بورڈ امتحان (BISE)**، یا **یونیورسٹی** (سرکاری یا نجی) کا ہے؟\n2. کیا یہ کلاس/اندرونی امتحان کی مارکنگ (ری چیکنگ/ری ایویلیوایشن) کا معاملہ ہے یا استاد کی ذاتی رنجش/امتیازی سلوک کی باقاعدہ شکایت ہے؟\n3. آپ کس شہر یا صوبے میں ہیں؟\n\nیہ بتانے کے بعد میں آپ کے ادارے کے مطابق درست دستیاب ریکارڈ اور عملی راستہ بتا دوں گا۔';
    }
    if (roman) {
      return 'Main aap ka masla samajh gaya: aap teacher ki taraf se jaan-boojh kar ya gusse mein fail karne aur unfair marking ke baare mein pooch rahe hain. Sahi shikayat ka forum aur tareeqa-e-kar institution ke level ke mutabiq alag hota hai (**school**, **college / BISE board exam**, ya **public / private university**), is liye main andaaze se koi qanoon, deadline ya HEC rule nahi bataunga.\n\nBaraye meharbani pehle yeh wazahat kar dein:\n1. Yeh mamla **school**, **college / board exam (BISE)**, ya **university** (public ya private) ka hai?\n2. Kya aap ko paper **rechecking / re-evaluation** karwani hai ya teacher ki zaati ranjish / bias / discrimination par formal grievance darj karwani hai?\n3. Aap kis shehar ya province mein hain?\n\nYeh batane ke baad main aap ke institution ke hisaab se verified records aur sahi agla qadam bata doonga.';
    }
    return 'I understand your concern is about a teacher deliberately failing a student or giving unfair marks out of anger or personal grudge. The proper complaint channel and rules differ substantially by institution type (**school**, **college / BISE board exam**, or **public vs. private university**), so I will not guess a statute, deadline, or HEC regulation without knowing your institution level.\n\nPlease clarify:\n1. Is this at a **school**, **college / board exam (BISE)**, or **university** (and is it public or private)?\n2. Are you seeking **paper rechecking / re-evaluation**, or filing a formal grievance for alleged personal retaliation or discrimination?\n3. Which city or province is the institution in?\n\nOnce you share this, I will provide the applicable verified guidance and next steps for your institution type.';
  }
  const out = [];
  // The either-or lead names the two directions ONE known party can mean. When the
  // money itself is untyped there is no pair to choose between — reciting every
  // situation would only pad the one question that decides the case.
  if (!resolved.unknownObject && resolved.candidates.length === 2) {
    const labels = resolved.candidates
      .map(c => SITUATION_SLOTS[c]?.label?.[urdu ? 'ur' : roman ? 'roman' : 'en'])
      .filter(Boolean);
    const joined = labels.length > 1
      ? `${labels.slice(0, -1).join(urdu ? '، ' : ', ')}${urdu ? ' یا ' : roman ? ' ya ' : ' or '}${labels[labels.length - 1]}`
      : labels[0];
    if (urdu) {
      out.push(`پہلے صرف ایک بات واضح کر لوں، کیونکہ اِن دونوں صورتوں کا طریقۂ کار مختلف ہو سکتا ہے: کیا معاملہ یہ ہے کہ ${joined}؟`);
    } else {
      out.push(roman
        ? `Main pehle sirf ek baat saaf karna chahta hoon, kyunke in dono suraton ka tareeqa alag ho sakta hai: kya baat yeh hai ke ${joined}?`
        : `Let me clear one thing first, because these two situations are handled differently: is it that ${joined}?`);
    }
  } else if (urdu) {
    out.push('پہلے صرف ایک بات واضح کر لوں، کیونکہ ہر قسم کے پیسے کا طریقۂ کار الگ ہوتا ہے۔');
  } else {
    out.push(roman
      ? 'Main pehle sirf ek baat saaf karna chahta hoon, kyunke har qisam ke paise ka tareeqa alag hota hai.'
      : 'Let me clear one thing first, because money of each kind is handled differently.');
  }
  if (urdu) {
    out.push('رقم کس چیز کی ہے — کرایہ، سیکورٹی/ایڈوانس، یا اُدھار — اور کتنے عرصے سے رکی ہوئی ہے؟');
  } else {
    out.push(roman
      ? 'Paise kis cheez ke hain — kiraya, security/advance, ya udhaar — aur kitne arsay se ruke hain?'
      : 'What is the money for — rent, security/advance, or a loan — and how long has it been outstanding?');
  }
  if (!resolved.cityGiven) {
    if (urdu) {
      out.push('اور معاملہ کس شہر یا صوبے میں ہے؟');
    } else {
      out.push(roman
        ? 'Aur muamla kis shehar ya province mein hai?'
        : 'And which city or province is the matter in?');
    }
  }
  return out.join(' ');
}

export const EVERYDAY_SITUATIONS = Object.keys(SITUATION_SLOTS);

/**
 * What the system understood, in the citizen's own words — used wherever an
 * answer must state the situation it is (or is not) grounded in.
 */
export function situationLabel(resolved, activeLang = 'en') {
  const slot = resolved && resolved.situation ? SITUATION_SLOTS[resolved.situation] : null;
  if (!slot) return null;
  return slot.label[activeLang === 'ur' ? 'ur' : activeLang === 'roman_urdu' ? 'roman' : 'en'];
}

/**
 * A situation we understood, but retrieval could not ground. Saying "I can't
 * find a record" without saying WHAT was understood reads as a general outage
 * and invites the citizen to repeat the whole story, so this states the reading
 * back, owns the gap without inventing a section / deadline / fee, and asks the
 * one fact that could bring a record into range.
 * @returns {string|null} null when nothing was resolved — the caller's generic
 *          topic probe is the right reply for an unclassifiable question.
 */
export function everydayUnverifiedNote(resolved, activeLang = 'en') {
  if (!resolved || !resolved.situation) return null;
  const roman = activeLang === 'roman_urdu';
  const urdu = activeLang === 'ur';
  const label = situationLabel(resolved, activeLang);
  const ask = resolved.cityGiven
    ? (urdu
      ? 'براہِ کرم بتائیں کہ آپ کے پاس اِس معاملے کا کوئی تحریری ثبوت ہے — معاہدہ، رسید، نوٹس یا ای میل؟ اِس سے صحیح قانون اور طریقۂ کار ڈھونڈنا آسان ہو جاتا ہے۔'
      : roman
        ? 'Baraye meharbani bataayein ke aap ke paas is muamlay ka koi likhata hai — agreement, receipt, notice ya email? Us se sahi qanoon aur procedure dhoondna asaan ho jata hai.'
        : 'Please tell me whether you have anything in writing about this — an agreement, a receipt, a notice or an email. It makes the right law and procedure much easier to find.')
    : (urdu
      ? 'براہِ کرم بتائیں کہ آپ کا معاملہ کس شہر یا صوبے میں ہے، کیونکہ قانون شہر کے حساب سے بدل سکتا ہے۔'
      : roman
        ? 'Baraye meharbani bataayein ke aap ka muamla kis shehar ya province mein hai, kyunke qanoon shehar ke hisaab se badal sakta hai.'
        : 'Please tell me which city or province the matter is in, because the applicable law changes by province.');
  if (urdu) {
    return `میں آپ کی بات سمجھ گیا: آپ کا مسئلہ ${label} ہے۔ لیکن میرے مستند ذخیرے میں اِس معاملے پر پورا مددگار ریکارڈ نہیں ملا، اِس لیے میں کوئی دفعتًا، مہلت یا فیس کا اندازہ نہیں لگاؤں گا۔ ${ask}`;
  }
  return roman
    ? `Main aap ki baat samajh gaya: aap ka masla ${label} hai. Lekin mere verified zakhire mein is muamlay par poora madad-ga record nahi mila, is liye main koi dafa, deadline ya fee ka andaaza nahi lagao ga. ${ask}`
    : `I understood your situation as: ${label}. I could not find a record in the verified corpus that covers it well enough, so I will not guess a section, deadline or fee. ${ask}`;
}

/**
 * A request to "file a complaint" that names no subject at all. Retrieval matches
 * the word "complaint" to the FIR-refusal record, so a citizen who never said a
 * crime happened was told how to challenge a refused FIR. The forum depends
 * entirely on the subject, so the honest reply is the one question that picks it.
 */
const COMPLAINT_ACTION = /\b(file|lodge|register|make|submit|darj|likh\w*|karna|karun|karoon|kaise|how\s+(?:do|can|should)\s+i|what\s+should\s+i\s+do)\b/i;
const COMPLAINT_SUBJECT = /\b(police|fir|thana|crime|criminal|offence|offense|theft|chori|robbery|dacoity|loot|fraud|cheat\w*|dhoka|forger\w*|jaali|harass\w*|assault|hurt|maar|threat\w*|dhamki|blackmail|extort\w*|tenant|landlord|kiraya|kiraye|rent|deposit|employer|malik|salary|wages|tankhwa|university|college|school|student|teacher|bank|cheque|consumer|product|service|shop|dukan|trader|neighbou?r|padosi|husband|wife|shohar|biwi|family|inheritance|wirasat|property|jaidad|land|zameen|doctor|hospital|company|online|cyber|social media|whatsapp|facebook|instagram|fake|defam\w*|utility|electric\w*|gas|water|society|insurance|bima|vehicle|traffic|accident|dowry|jahez|child|bacha|job|workplace|office|boss|manager|discriminat\w*)\b/i;

export function bareComplaintClarification(userQuery, activeLang = 'en') {
  const q = String(userQuery || '');
  if (!/\b(complaint|shikayat)\b/i.test(q) && !/شکایت/.test(q)) return null;
  if (!COMPLAINT_ACTION.test(q)) return null;
  if (COMPLAINT_SUBJECT.test(q)) return null;
  const roman = activeLang === 'roman_urdu';
  const urdu = activeLang === 'ur';
  if (urdu) {
    return 'شکایت کہاں درج ہوگی، اس کا انحصار اس بات پر ہے کہ شکایت کس معاملے سے متعلق ہے — کوئی جرم یا خطرہ (پولیس / ایف آئی آر)، دکاندار یا سروس کا مسئلہ (کنزیومر کورٹ)، تنخواہ یا نوکری کا تنازع (لیبر کورٹ)، یونیورسٹی یا اسکول کا فیصلہ (ادارہ جاتی محتسب)، بینک اکاؤنٹ یا کٹوتی کا مسئلہ، یا آن لائن فراڈ/ہراسانی (ایف آئی اے سائبر کرائم)۔ براہِ کرم بتائیں: **کیا واقعہ پیش آیا، شکایت کس کے خلاف ہے، اور آپ کس شہر یا صوبے میں ہیں؟**';
  }
  return roman
    ? 'Shikayat kahan darj hogi, yeh is baat par depend karta hai ke shikayat kis cheez ke baare mein hai — koi jurm ya jaan ka khatra (police/FIR), dukandar ya service ka masla (consumer forum), tankhwa ya naukri (Labour Court), university/school ka faisla (institutional grievance), bank account ya deduction ka masla, ya online jali profile (FIA cybercrime). Baraye meharbani bataayein: **kya hua, shikayat kis ke khilaf hai, aur aap kis shehar ya province mein hain?** Phir main sahi forum, dastavez aur agla qadam bata dunga — bina kisi andaaze ke.'
    : 'Where a complaint goes depends entirely on what it is about — a crime or a threat to safety (police / FIR), a trader or service problem (consumer forum), withheld wages or a job dispute (Labour Court), a university or school decision (institutional grievance or Ombudsperson), a bank account or charge dispute, or online impersonation (FIA cybercrime). Please tell me **what happened, who the complaint is against, and your city or province** — then I will identify the relevant area and ask for details before naming a route.';
}
