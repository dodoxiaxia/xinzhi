// 期刊档次表。用规范化刊名（NFKC、标点转空格、合并空格、小写）与静态别名表做全名精确匹配，不用子串。
// JAMA Cardiology 不会进入 JAMA；Nature Medicine 不会进入 Nature；The Lancet Digital Health 不会进入 The Lancet。
(function (global) {
  function normalizeJournalName(s) {
    return String(s || '')
      .normalize('NFKC')
      .replace(/[:.\-–—]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function dedupeNames(list) {
    const seen = Object.create(null);
    return list.filter(n => {
      const k = normalizeJournalName(n);
      if (!k || seen[k]) return false;
      seen[k] = true;
      return true;
    });
  }

  // 历史 AI 档名单（专供 LEGACY_JOURNAL_TIERS 保持旧链接语义，不改动内容）。
  const LEGACY_AI_NAMES = [
    'NEJM AI',
    'The Lancet Digital Health',
    'npj Digital Medicine',
    'NPJ Digital Medicine',
    'Nature Machine Intelligence',
    'JMIR',
    'JMIR AI',
    'JMIR Biomedical Engineering',
    'JMIR Medical Informatics',
    'Journal of the American Medical Informatics Association',
    'European Heart Journal - Digital Health'
  ];

  const LEGACY_AI_SUGGESTED = [
    'BMJ Digital Health & AI',
    'npj Artificial Intelligence',
    'International Journal of Medical Informatics',
    'BMC Medical Informatics and Decision Making',
    'Frontiers in Digital Health',
    'Intelligent Medicine',
    'Informatics in Medicine Unlocked',
    'Journal of Biomedical Informatics',
    'Journal of Imaging Informatics in Medicine',
    'Artificial Intelligence'
  ];

  const JOURNAL_TIERS = [
    {
      id: 'cardioClinical',
      short: '临床',
      title: '心血管临床',
      names: [
        'Circulation',
        'JACC',
        'JAMA Cardiology',
        'European Heart Journal',
        'Circulation: Cardiovascular Interventions',
        'Circulation: Heart Failure',
        'Circulation: Genomic and Precision Medicine',
        'Circulation: Cardiovascular Imaging',
        'Circulation: Cardiovascular Quality and Outcomes',
        'JACC: Case Reports',
        'JACC: Cardiovascular Interventions',
        'JACC: Advances',
        'JACC: Heart Failure',
        'JACC: Cardiovascular Imaging',
        'JACC: Clinical Electrophysiology',
        'JACC Asia',
        'European Heart Journal - Cardiovascular Imaging',
        'European Heart Journal - Cardiovascular Pharmacotherapy',
        'European Heart Journal Supplements',
        'Heart Rhythm',
        'Heart Rhythm O2',
        'Journal of the American Heart Association',
        'Heart',
        'Europace',
        'Nature Reviews Cardiology',
        'Stroke',
        'Cardiovascular Diabetology',
        'Journal of Cardiovascular Electrophysiology',
        'European Journal of Heart Failure',
        'Hypertension',
        'Circulation: Arrhythmia and Electrophysiology',
        'Catheterization and Cardiovascular Interventions',
        'American Journal of Cardiology',
        'Heart, Lung and Circulation',
        'International Journal of Cardiology',
        'Frontiers in Cardiovascular Medicine',
        'EuroIntervention',
        'European Journal of Preventive Cardiology',
        'American Heart Journal',
        'Cardiovascular Revascularization Medicine',
        'Progress in Cardiovascular Diseases',
        'Atherosclerosis',
        'Journal of the American Society of Echocardiography',
        'Open Heart',
        'Clinical Research in Cardiology',
        'Journal of Stroke and Cerebrovascular Diseases',
        'Circulation Journal',
        'Journal of Hypertension',
        'Stroke: Vascular and Interventional Neurology',
        '中华心血管病杂志',
        'European Heart Journal: Acute Cardiovascular Care',
        'Global Heart',
        'Journal of Cardiac Failure',
        'Journal of Thoracic and Cardiovascular Surgery',
        'ESC Heart Failure',
        'Hypertension Research',
        'Journal of Cardiovascular Computed Tomography',
        'Clinical Cardiology',
        'Trends in Cardiovascular Medicine',
        'American Journal of Hypertension',
        'Canadian Journal of Cardiology',
        'Journal of Arrhythmia',
        'BMC Cardiovascular Disorders',
        'European Heart Journal - Quality of Care and Clinical Outcomes',
        'Journal of Cardiovascular Magnetic Resonance',
        'Pacing and Clinical Electrophysiology',
        'Radiology: Cardiothoracic Imaging',
        'Stroke and Vascular Neurology',
        'npj Cardiovascular Health',
        '实用心脑肺血管病杂志',
        // config/extra_feeds.json 中 0 篇但明确属于心血管临床的订阅刊
        'IJC Heart & Vasculature',
        'Journal of Human Hypertension',
        'International Journal of Stroke',
        'European Journal of Cardio-Thoracic Surgery',
        'Journal of Stroke',
        'European Stroke Journal'
      ],
      suggested: []
    },
    {
      id: 'generalMedicine',
      short: '综合',
      title: '综合医学',
      names: [
        'The Lancet',
        'New England Journal of Medicine',
        'JAMA',
        'The BMJ',
        'Nature Medicine',
        'JAMA Network Open',
        'JAMA Internal Medicine',
        'Annals of Internal Medicine',
        'eClinicalMedicine',
        'Communications Medicine',
        'Nature Health',
        'NEJM Evidence',
        'PLOS Medicine',
        '中国全科医学',
        'BMJ Evidence-Based Medicine',
        '中华内科杂志',
        '中华医学杂志',
        'BMJ Medicine',
        'BMC Medicine',
        'Medical Journal of Australia',
        // config/journal-metrics.json 中 0 篇但明确属于综合医学的期刊
        'BMJ Open'
      ],
      suggested: []
    },
    {
      id: 'ai',
      short: 'AI',
      title: 'AI 期刊',
      names: [
        'NEJM AI',
        'The Lancet Digital Health',
        'npj Digital Medicine',
        'Nature Machine Intelligence',
        'JMIR',
        'JMIR AI',
        'JMIR Biomedical Engineering',
        'JMIR Medical Informatics',
        'Journal of the American Medical Informatics Association',
        'European Heart Journal - Digital Health',
        'BMJ Digital Health & AI',
        'npj Artificial Intelligence',
        'International Journal of Medical Informatics',
        'BMC Medical Informatics and Decision Making',
        'Frontiers in Digital Health',
        'Intelligent Medicine',
        'Informatics in Medicine Unlocked',
        'Journal of Biomedical Informatics',
        'Journal of Imaging Informatics in Medicine',
        'Artificial Intelligence',
        'PLOS Digital Health',
        'JAMIA Open',
        'Radiology: Artificial Intelligence',
        'Artificial Intelligence in Medicine',
        'BMJ Health & Care Informatics',
        'JMIR Cardio',
        // config/extra_feeds.json 中 0 篇但明确属于数字健康/AI医疗的订阅刊
        'Cardiovascular Digital Health Journal',
        'Digital Health'
      ],
      suggested: []
    },
    {
      id: 'basicTranslational',
      short: '转化',
      title: '基础与转化',
      names: [
        'Circulation Research',
        'JACC: Basic to Translational Science',
        'Cardiovascular Research',
        'Nature Cardiovascular Research',
        'Arteriosclerosis, Thrombosis, and Vascular Biology',
        'American Journal of Physiology - Heart and Circulatory Physiology'
      ],
      suggested: []
    },
    {
      id: 'generalScience',
      short: '综科',
      title: '综合科学',
      names: [
        'Nature',
        'Science',
        'Nature Communications',
        'Scientific Reports',
        'Science Advances',
        'PNAS'
      ],
      suggested: []
    },
    {
      id: 'nonJournal',
      short: '非期刊',
      title: '非期刊来源',
      names: [
        'arXiv',
        'OpenAI News',
        'Nature News',
        'JN Learning',
        '会议与会议稿',
        'TechRxiv',
        'News Center',
        'KDD',
        'medRxiv',
        'Working Papers',
        'ACM会议稿',
        'AMIA会议稿',
        'EMNLP',
        'IEEE International Conference on Healthcare Informatics',
        'IJCAI',
        'nejm系列',
        'AI评论',
        '博客与评论',
        'Springer图书'
      ],
      suggested: []
    },
    {
      id: 'other',
      short: '其他',
      title: '其他期刊',
      names: [],
      suggested: []
    }
  ];

  // 退役可见档：仅用于兼容已发出的旧链接（如 ?jtier=review、?jtier=flagship&jvis=1），不在顶栏渲染。
  const RETIRED_VISIBLE_TIERS = [
    {
      id: 'review',
      short: '综述',
      title: '综述（旧链接）',
      names: [
        'Nature Reviews Cardiology'
      ]
    },
    {
      id: 'flagship',
      short: '顶刊',
      title: '顶刊（旧链接）',
      names: [
        'Science',
        'Nature'
      ]
    }
  ];

  // 历史档次表：专供旧 jtier URL 兼容解析与筛选，不影响可见菜单。
  const LEGACY_JOURNAL_TIERS = [
    {
      id: 'flagship',
      short: '顶刊',
      title: '顶刊',
      names: [
        'New England Journal of Medicine',
        'The Lancet',
        'JAMA',
        'The BMJ',
        'Science',
        'Nature'
      ],
      suggested: []
    },
    {
      id: 'cardioMain',
      short: '心刊',
      title: '心血管主刊',
      names: [
        'Circulation',
        'JACC',
        'JAMA Cardiology',
        'European Heart Journal',
        'Nature Medicine'
      ],
      suggested: [
        'Nature Cardiovascular Research',
        'Nature Reviews Cardiology',
        'Circulation Research'
      ]
    },
    {
      id: 'cardioSub',
      short: '子刊',
      title: '心血管子刊',
      names: [
        'Circulation: Cardiovascular Interventions',
        'Circulation: Heart Failure',
        'Circulation: Genomic and Precision Medicine',
        'Circulation: Cardiovascular Imaging',
        'Circulation: Cardiovascular Quality and Outcomes',
        'JACC: Case Reports',
        'JACC: Cardiovascular Interventions',
        'JACC: Advances',
        'JACC: Heart Failure',
        'JACC: Cardiovascular Imaging',
        'JACC: Clinical Electrophysiology',
        'JACC Asia',
        'JACC: Basic to Translational Science',
        'European Heart Journal - Cardiovascular Imaging',
        'European Heart Journal - Cardiovascular Pharmacotherapy',
        'European Heart Journal Supplements',
        'Heart Rhythm',
        'Heart Rhythm O2',
        'Journal of the American Heart Association',
        'Heart',
        'Europace'
      ],
      suggested: [
        'European Journal of Heart Failure',
        'Journal of Cardiovascular Electrophysiology',
        'Cardiovascular Research',
        'Hypertension',
        'Arteriosclerosis, Thrombosis, and Vascular Biology',
        'Pacing and Clinical Electrophysiology',
        'npj Cardiovascular Health',
        'American Heart Journal',
        'Journal of Arrhythmia',
        '中华心血管病杂志'
      ]
    },
    {
      id: 'ai',
      short: 'AI',
      title: 'AI 期刊',
      names: LEGACY_AI_NAMES.slice(),
      suggested: LEGACY_AI_SUGGESTED.slice()
    },
    {
      id: 'other',
      short: '其他',
      title: '其他期刊',
      names: [],
      suggested: []
    }
  ];

  // config/journal-metrics.json 中 kind === 'journal' 的全部主名（仅用于别名碰撞校验，不参与分档）。
  const KNOWN_STANDALONE_JOURNALS = [
    'American Heart Journal',
    'American Journal of Physiology - Heart and Circulatory Physiology',
    'Annals of Internal Medicine',
    'Arabian Journal for Science and Engineering',
    'Archivos de Bronconeumología',
    'Arteriosclerosis, Thrombosis, and Vascular Biology',
    'Artificial Intelligence',
    'BMC Cardiovascular Disorders',
    'BMC Medical Education',
    'BMC Medical Informatics and Decision Making',
    'BMC Medicine',
    'BMJ Digital Health & AI',
    'BMJ Evidence-Based Medicine',
    'BMJ Open',
    'Cardiovascular Diabetology',
    'Cardiovascular Research',
    'Cell Reports Medicine',
    'Circulation',
    'Circulation Research',
    'Circulation: Arrhythmia and Electrophysiology',
    'Circulation: Cardiovascular Imaging',
    'Circulation: Cardiovascular Interventions',
    'Circulation: Cardiovascular Quality and Outcomes',
    'Circulation: Genomic and Precision Medicine',
    'Circulation: Heart Failure',
    'Communications Medicine',
    'Communications Psychology',
    'Computers in Biology and Medicine',
    'Diagnostics',
    'Europace',
    'European Heart Journal',
    'European Heart Journal - Cardiovascular Imaging',
    'European Heart Journal - Cardiovascular Pharmacotherapy',
    'European Heart Journal - Digital Health',
    'European Heart Journal Supplements',
    'European Journal of Clinical Nutrition',
    'European Journal of Heart Failure',
    'Frontiers in Digital Health',
    'Heart',
    'Heart Rhythm',
    'Heart Rhythm O2',
    'Hypertension',
    'Infection',
    'Informatics in Medicine Unlocked',
    'Information Fusion',
    'Intelligent Medicine',
    'Intelligent Systems with Applications',
    'International Journal of Cardiology',
    'International Journal of Medical Informatics',
    'International Journal of Telemedicine and Applications',
    'JACC',
    'JACC Asia',
    'JACC: Advances',
    'JACC: Basic to Translational Science',
    'JACC: Cardiovascular Imaging',
    'JACC: Cardiovascular Interventions',
    'JACC: Case Reports',
    'JACC: Clinical Electrophysiology',
    'JACC: Heart Failure',
    'JAMA',
    'JAMA Cardiology',
    'JAMA Health Forum',
    'JAMA Internal Medicine',
    'JAMA Network Open',
    'JAMA Neurology',
    'JAMA Oncology',
    'JAMA Ophthalmology',
    'JAMA Otolaryngology-Head & Neck Surgery',
    'JAMA Pediatrics',
    'JAMA Psychiatry',
    'JAMA Surgery',
    'JMIR AI',
    'JMIR Biomedical Engineering',
    'JMIR Medical Informatics',
    'Journal of Arrhythmia',
    'Journal of Biomedical Informatics',
    'Journal of Cardiovascular Electrophysiology',
    'Journal of Clinical Medicine',
    'Journal of Imaging Informatics in Medicine',
    'Journal of Thoracic Disease',
    'Journal of the American Heart Association',
    'Journal of the American Medical Informatics Association',
    'Leukemia',
    'Life',
    'Medical Journal of Australia',
    'Medicina',
    'Medicine',
    'NEJM AI',
    'NEJM Catalyst',
    'NEJM Evidence',
    'National Science Review',
    'Nature',
    'Nature Aging',
    'Nature Biomedical Engineering',
    'Nature Biotechnology',
    'Nature Cancer',
    'Nature Cardiovascular Research',
    'Nature Communications',
    'Nature Computational Science',
    'Nature Electronics',
    'Nature Health',
    'Nature Human Behaviour',
    'Nature Machine Intelligence',
    'Nature Materials',
    'Nature Medicine',
    'Nature Mental Health',
    'Nature Metabolism',
    'Nature Methods',
    'Nature Microbiology',
    'Nature Protocols',
    'Nature Reviews Bioengineering',
    'Nature Reviews Cancer',
    'Nature Reviews Cardiology',
    'Nature Reviews Clinical Oncology',
    'Nature Reviews Gastroenterology & Hepatology',
    'Nature Reviews Neurology',
    'Nature Reviews Psychology',
    'Nature Reviews Urology',
    'Neural Computing and Applications',
    'New England Journal of Medicine',
    'PNAS',
    'PNAS Nexus',
    'Pacing and Clinical Electrophysiology',
    'Postgraduate Medical Journal',
    'Progress in Cardiovascular Diseases',
    'Science',
    'Science Advances',
    'Science Robotics',
    'Scientific Reports',
    'Stroke',
    'Stroke and Vascular Neurology',
    'Technological Forecasting and Social Change',
    'The BMJ',
    'The Clinical Teacher',
    'The Lancet',
    'The Lancet Diabetes & Endocrinology',
    'The Lancet Digital Health',
    'The Lancet Global Health',
    'The Lancet Healthy Longevity',
    'The Lancet Neurology',
    'The Lancet Oncology',
    'The Lancet Primary Care',
    'The Lancet Public Health',
    'The Lancet Rheumatology',
    'Trends in Cardiovascular Medicine',
    'eClinicalMedicine',
    'eLife',
    'npj Artificial Intelligence',
    'npj Cardiovascular Health',
    'npj Digital Medicine',
    'npj Gut and Liver',
    'npj Health Systems',
    '中华传染病杂志',
    '中华健康管理学杂志',
    '中华儿科杂志',
    '中华内科杂志',
    '中华医学教育杂志',
    '中华医学杂志',
    '中华围产医学杂志',
    '中华外科杂志',
    '中华心血管病杂志',
    '中华放射肿瘤学杂志',
    '中华病理学杂志',
    '中华眼科杂志',
    '中华精神科杂志',
    '中华结核和呼吸杂志',
    '中华胸部外科电子杂志',
    '中华药械研究与临床',
    '中华行为医学与脑科学杂志',
    '中国全科医学',
    '中国卫生政策研究',
    '中国小儿急救医学',
    '中国科学：信息科学',
    '国际麻醉学与复苏杂志',
    '实用心脑肺血管病杂志',
    '计算机辅助设计与图形学学报',
    'Frontiers in Medicine',
    'Frontiers in Physiology'
  ];

  // 内置静态别名对数组（不依赖 window.JOURNAL_METRICS，保持 vm.runInContext 独立可测）。
  // 改用数组逐条 register，防止对象字面量静默覆盖同拼写重复键。
  // 仅登记中英双语名、config/journal-metrics.json 中已入档期刊(kind=journal)的 aliases 及无歧义常见缩写。
  const JOURNAL_ALIAS_PAIRS = [
    // 中英双语刊名
    ['Zhonghua Xin Xue Guan Bing Za Zhi (中华心血管病杂志)', '中华心血管病杂志'],
    ['Zhonghua Xin Xue Guan Bing Za Zhi', '中华心血管病杂志'],
    ['National Medical Journal of China (中华医学杂志)', '中华医学杂志'],
    ['National Medical Journal of China', '中华医学杂志'],

    // 心血管临床
    ['J Am Coll Cardiol', 'JACC'],
    ['Journal of the American College of Cardiology', 'JACC'],
    ['JAMA Cardiology Current Issue', 'JAMA Cardiology'],
    ['JAMA Cardiology Online First', 'JAMA Cardiology'],
    ['JAMA cardiology', 'JAMA Cardiology'],
    ['JAMA: Cardiology Topic Collection', 'JAMA Cardiology'],
    ['JAMA Cardiol', 'JAMA Cardiology'],
    ['EHJ', 'European Heart Journal'],
    ['EHJ: Advance Access', 'European Heart Journal'],
    ['EHJ: Current Issue', 'European Heart Journal'],
    ['European heart journal', 'European Heart Journal'],
    ['Eur Heart J', 'European Heart Journal'],
    ['Circ: Cardiovascular Interventions', 'Circulation: Cardiovascular Interventions'],
    ['Circulation. Cardiovascular interventions', 'Circulation: Cardiovascular Interventions'],
    ['Circulation: Interventions', 'Circulation: Cardiovascular Interventions'],
    ['Circ Heart Failure', 'Circulation: Heart Failure'],
    ['Circulation. Heart failure', 'Circulation: Heart Failure'],
    ['Circ Genomic and Precision Medicine', 'Circulation: Genomic and Precision Medicine'],
    ['Circulation. Genomic and precision medicine', 'Circulation: Genomic and Precision Medicine'],
    ['Circulation: Genomic Med', 'Circulation: Genomic and Precision Medicine'],
    ['Circ CV Imaging', 'Circulation: Cardiovascular Imaging'],
    ['Circulation. Cardiovascular imaging', 'Circulation: Cardiovascular Imaging'],
    ['Circulation: Imaging', 'Circulation: Cardiovascular Imaging'],
    ['Circulation: CQO', 'Circulation: Cardiovascular Quality and Outcomes'],
    ['Circulation: Outcomes', 'Circulation: Cardiovascular Quality and Outcomes'],
    ['Circulation: Population Health and Outcomes', 'Circulation: Cardiovascular Quality and Outcomes'],
    ['Circ: AE', 'Circulation: Arrhythmia and Electrophysiology'],
    ['Circulation. Arrhythmia and electrophysiology', 'Circulation: Arrhythmia and Electrophysiology'],
    ['Circulation: AE', 'Circulation: Arrhythmia and Electrophysiology'],
    ['Circulation: Arrhythmia & EP', 'Circulation: Arrhythmia and Electrophysiology'],
    ['JACC. Cardiovascular interventions', 'JACC: Cardiovascular Interventions'],
    ['JACC: Interventions', 'JACC: Cardiovascular Interventions'],
    ['JACC Advances', 'JACC: Advances'],
    ['JACC. Advances', 'JACC: Advances'],
    ['JACC Heart Failure', 'JACC: Heart Failure'],
    ['JACC. Heart failure', 'JACC: Heart Failure'],
    ['JACC. Cardiovascular imaging', 'JACC: Cardiovascular Imaging'],
    ['JACC: Cardio Imaging', 'JACC: Cardiovascular Imaging'],
    ['JACC. Clinical electrophysiology', 'JACC: Clinical Electrophysiology'],
    ['JACC: CE', 'JACC: Clinical Electrophysiology'],
    ['JACC: Asia', 'JACC Asia'],
    ['European heart journal. Cardiovascular Imaging', 'European Heart Journal - Cardiovascular Imaging'],
    ['EHJ - Cardiovasc Pharmacotherapy', 'European Heart Journal - Cardiovascular Pharmacotherapy'],
    ['EHJ - Cardiovascular Pharmacotherapy', 'European Heart Journal - Cardiovascular Pharmacotherapy'],
    ['European heart journal. Cardiovascular pharmacotherapy', 'European Heart Journal - Cardiovascular Pharmacotherapy'],
    ['Heart rhythm', 'Heart Rhythm'],
    ['HeartRhythm', 'Heart Rhythm'],
    ['JAHA', 'Journal of the American Heart Association'],
    ['J Am Heart Assoc', 'Journal of the American Heart Association'],
    ['Heart (British Cardiac Society)', 'Heart'],
    ['Heart Online First', 'Heart'],
    ['Europace : European pacing, arrhythmias, and cardiac electrophysiology : journal of the working groups on cardiac pacing, arrhythmias, and cardiac cellular electrophysiology of the European Society of Cardiology', 'Europace'],
    ['Nat Rev Cardiol', 'Nature Reviews Cardiology'],
    ['Cardiovascular diabetology', 'Cardiovascular Diabetology'],
    ['Cardiovasc Diabetol', 'Cardiovascular Diabetology'],
    ['J. Cardiovasc. Electrophysiol. (JCE)', 'Journal of Cardiovascular Electrophysiology'],
    ['JCE', 'Journal of Cardiovascular Electrophysiology'],
    ['Journal of cardiovascular electrophysiology', 'Journal of Cardiovascular Electrophysiology'],
    ['EJHF', 'European Journal of Heart Failure'],
    ['Euro J Heart Failure', 'European Journal of Heart Failure'],
    ['European journal of heart failure', 'European Journal of Heart Failure'],
    ['Eur J Heart Fail', 'European Journal of Heart Failure'],
    ['Hypertension (Dallas, Tex. : 1979)', 'Hypertension'],
    ['CCI', 'Catheterization and Cardiovascular Interventions'],
    ['Catheter Cardiovasc Interv', 'Catheterization and Cardiovascular Interventions'],
    ['AJC', 'American Journal of Cardiology'],
    ['Am J Cardiol', 'American Journal of Cardiology'],
    ['IJC', 'International Journal of Cardiology'],
    ['Int. J. Cardiology (IJC)', 'International Journal of Cardiology'],
    ['Int J Cardiol', 'International Journal of Cardiology'],
    ['AHJ', 'American Heart Journal'],
    ['Am Heart J', 'American Heart Journal'],
    ['Progress in Cardio Dis', 'Progress in Cardiovascular Diseases'],
    ['PCVD', 'Progress in Cardiovascular Diseases'],

    // 综合医学
    ['Lancet (London, England)', 'The Lancet'],
    ['Lancet', 'The Lancet'],
    ['N Engl J Med', 'New England Journal of Medicine'],
    ['NEJM', 'New England Journal of Medicine'],
    ['The New England journal of medicine', 'New England Journal of Medicine'],
    ['JAMA Current Issue', 'JAMA'],
    ['JAMA Online First', 'JAMA'],
    ['BMJ', 'The BMJ'],
    ['BMJ (Clinical research ed.)', 'The BMJ'],
    ['Nature medicine', 'Nature Medicine'],
    ['Nat Med', 'Nature Medicine'],
    ['JAMA Network Open Most Read', 'JAMA Network Open'],
    ['JAMA Network Open New Online', 'JAMA Network Open'],
    ['JAMA network open', 'JAMA Network Open'],
    ['JAMA Netw Open', 'JAMA Network Open'],
    ['JAMA IM Current Issue', 'JAMA Internal Medicine'],
    ['JAMA IM Online First', 'JAMA Internal Medicine'],
    ['JAMA internal medicine', 'JAMA Internal Medicine'],
    ['JAMA Intern Med', 'JAMA Internal Medicine'],
    ['Ann Intern Med', 'Annals of Internal Medicine'],
    ['NEJM Evid', 'NEJM Evidence'],

    // AI 期刊
    ['Lancet Digital Health', 'The Lancet Digital Health'],
    ['NPJ Digital Medicine', 'npj Digital Medicine'],
    ['NPJ digital medicine', 'npj Digital Medicine'],
    ['Nat Mach Intell', 'Nature Machine Intelligence'],
    ['JAMIA', 'Journal of the American Medical Informatics Association'],
    ['JAMIA-1', 'Journal of the American Medical Informatics Association'],
    ['JAMIA-2', 'Journal of the American Medical Informatics Association'],
    ['EHJ- Digital Health Advance Access', 'European Heart Journal - Digital Health'],
    ['EHJ-Digital Health', 'European Heart Journal - Digital Health'],
    ['EHJ - Digital Health', 'European Heart Journal - Digital Health'],
    ['European heart journal. Digital health', 'European Heart Journal - Digital Health'],
    ['BMJ Digital Health', 'BMJ Digital Health & AI'],
    ['BMJ Digital Health & AI current issue', 'BMJ Digital Health & AI'],
    ['BMJ Digital Health & AI recent issues', 'BMJ Digital Health & AI'],
    ['BMJ digital health & AI', 'BMJ Digital Health & AI'],

    // 基础与转化
    ['Circulation research', 'Circulation Research'],
    ['Circ Res', 'Circulation Research'],
    ['JACC: BTS', 'JACC: Basic to Translational Science'],
    ['Cardiovascular research', 'Cardiovascular Research'],
    ['Cardiovasc Res', 'Cardiovascular Research'],
    ['ATVB', 'Arteriosclerosis, Thrombosis, and Vascular Biology'],

    // 综合科学
    ['Nat Commun', 'Nature Communications'],
    ['Sci Rep', 'Scientific Reports'],
    ['Science Magazine', 'Science'],
    ['Science Advances: ToC', 'Science Advances'],
    ['Sci Adv', 'Science Advances'],
    ['PNAS-current', 'PNAS']
  ];
  const JOURNAL_ALIASES = Object.create(null);

  const nameToTier = Object.create(null);
  const nameToCanon = Object.create(null);
  const canonKeys = Object.create(null);
  const standaloneKeys = Object.create(null);
  const canonToAliases = Object.create(null);
  const suggestedSet = Object.create(null);
  const registeredAliasSpellings = new Set();

  function registerStandalone(name) {
    const key = normalizeJournalName(name);
    if (!key) return;
    if (!standaloneKeys[key]) standaloneKeys[key] = name;
  }

  function register(name, tierId, suggested, canonTarget) {
    const key = normalizeJournalName(name);
    if (!key) return;
    if (canonTarget !== undefined) {
      if (registeredAliasSpellings.has(name)) {
        throw new Error('journal-tiers: duplicate alias "' + name + '"');
      }
      registeredAliasSpellings.add(name);
      const targetKey = normalizeJournalName(canonTarget);
      if (!targetKey) return;
      const targetCanon = canonKeys[targetKey] || canonTarget;
      const targetTier = nameToTier[targetKey] || tierId || 'other';
      const collidingCanon = canonKeys[key] || standaloneKeys[key];
      if (collidingCanon && normalizeJournalName(collidingCanon) !== targetKey) {
        throw new Error('journal-tiers: alias "' + name + '" collides with canonical journal "' + collidingCanon + '"');
      }
      if (nameToCanon[key] && normalizeJournalName(nameToCanon[key]) !== targetKey) {
        throw new Error('journal-tiers: alias "' + name + '" maps to both "' + nameToCanon[key] + '" and "' + targetCanon + '"');
      }
      if (nameToTier[key] && nameToTier[key] !== targetTier) {
        throw new Error('journal-tiers: alias "' + name + '" is assigned to both ' + nameToTier[key] + ' and ' + targetTier);
      }
      if (!nameToCanon[key]) nameToCanon[key] = targetCanon;
      if (!nameToTier[key]) nameToTier[key] = targetTier;
      if (!canonToAliases[targetKey]) canonToAliases[targetKey] = [];
      if (!canonToAliases[targetKey].includes(name)) canonToAliases[targetKey].push(name);
      return;
    }
    if (nameToTier[key] && nameToTier[key] !== tierId) {
      throw new Error('journal-tiers: "' + name + '" is assigned to both ' + nameToTier[key] + ' and ' + tierId);
    }
    if (canonKeys[key] && canonKeys[key] !== name) {
      throw new Error('journal-tiers: "' + name + '" collides with canonical journal "' + canonKeys[key] + '"');
    }
    nameToTier[key] = tierId;
    nameToCanon[key] = name;
    canonKeys[key] = name;
    registerStandalone(name);
    if (suggested) suggestedSet[key] = true;
  }

  JOURNAL_TIERS.forEach(tier => {
    (tier.names || []).forEach(n => register(n, tier.id, false));
    (tier.suggested || []).forEach(n => register(n, tier.id, true));
  });
  RETIRED_VISIBLE_TIERS.forEach(tier => {
    (tier.names || []).forEach(registerStandalone);
  });
  LEGACY_JOURNAL_TIERS.forEach(tier => {
    (tier.names || []).forEach(registerStandalone);
    (tier.suggested || []).forEach(registerStandalone);
  });
  KNOWN_STANDALONE_JOURNALS.forEach(registerStandalone);

  JOURNAL_ALIAS_PAIRS.forEach(pair => {
    const alias = pair[0];
    const canon = pair[1];
    const canonKey = normalizeJournalName(canon);
    if (!canonKeys[canonKey]) {
      throw new Error('journal-tiers: alias "' + alias + '" targets unknown canonical journal "' + canon + '"');
    }
    register(alias, nameToTier[canonKey], false, canonKeys[canonKey]);
    if (!Object.prototype.hasOwnProperty.call(JOURNAL_ALIASES, alias)) {
      JOURNAL_ALIASES[alias] = canon;
    }
  });

  const legacyNameToTier = Object.create(null);
  const legacyTierSets = Object.create(null);
  const legacyAssignedKeys = new Set();
  LEGACY_JOURNAL_TIERS.forEach(tier => {
    if (tier.id === 'other') return;
    const set = new Set();
    const all = (tier.names || []).concat(tier.suggested || []);
    all.forEach(n => {
      const key = normalizeJournalName(n);
      if (!key) return;
      set.add(key);
      legacyAssignedKeys.add(key);
      if (!legacyNameToTier[key]) legacyNameToTier[key] = tier.id;
    });
    legacyTierSets[tier.id] = set;
  });

  const retiredTierSets = Object.create(null);
  RETIRED_VISIBLE_TIERS.forEach(tier => {
    const set = new Set();
    (tier.names || []).forEach(n => {
      const key = normalizeJournalName(n);
      if (key) set.add(key);
    });
    retiredTierSets[tier.id] = set;
  });

  function canonName(name) {
    const key = normalizeJournalName(name);
    return nameToCanon[key] || String(name || '').trim().replace(/\s+/g, ' ');
  }

  function canonicalKey(name) {
    return normalizeJournalName(canonName(name));
  }

  function tierOfName(name) {
    const key = canonicalKey(name);
    if (!key) return 'other';
    return nameToTier[key] || 'other';
  }

  function legacyTierOfName(name) {
    const key = canonicalKey(name);
    if (!key) return 'other';
    return legacyNameToTier[key] || 'other';
  }

  function aliasesOf(canon) {
    const key = canonicalKey(canon);
    if (!key) return [];
    return (canonToAliases[key] || []).slice();
  }

  function isSuggestedName(name) {
    return !!suggestedSet[normalizeJournalName(name)];
  }

  function namesInTier(tierId, includeSuggested) {
    const tier = JOURNAL_TIERS.find(t => t.id === tierId);
    if (!tier) return [];
    const list = (tier.names || []).slice();
    if (includeSuggested !== false) list.push.apply(list, tier.suggested || []);
    return dedupeNames(list);
  }

  function namesInLegacyTier(tierId, includeSuggested) {
    const tier = LEGACY_JOURNAL_TIERS.find(t => t.id === tierId);
    if (!tier || tier.id === 'other') return [];
    const list = (tier.names || []).slice();
    if (includeSuggested !== false) list.push.apply(list, tier.suggested || []);
    return dedupeNames(list);
  }

  function isLegacyTierId(tierId) {
    return LEGACY_JOURNAL_TIERS.some(t => t.id === tierId);
  }

  function isVisibleTierId(tierId) {
    return JOURNAL_TIERS.some(t => t.id === tierId);
  }

  function isRetiredVisibleTierId(tierId) {
    return RETIRED_VISIBLE_TIERS.some(t => t.id === tierId);
  }

  function legacyTierDef(tierId) {
    return LEGACY_JOURNAL_TIERS.find(t => t.id === tierId) || null;
  }

  function retiredTierDef(tierId) {
    return RETIRED_VISIBLE_TIERS.find(t => t.id === tierId) || null;
  }

  function matchesLegacyTier(name, tierId) {
    const key = canonicalKey(name);
    if (!key || !tierId) return false;
    if (tierId === 'other') return !legacyAssignedKeys.has(key);
    if (legacyTierSets[tierId]) return legacyTierSets[tierId].has(key);
    if (retiredTierSets[tierId]) return retiredTierSets[tierId].has(key);
    return false;
  }

  function matchesTierFilter(name, tierId, legacyFlag) {
    const key = canonicalKey(name);
    if (!key) return false;
    if (!tierId) return true;
    if (legacyFlag) return matchesLegacyTier(name, tierId);
    if (isVisibleTierId(tierId)) return tierOfName(name) === tierId;
    if (retiredTierSets[tierId]) return retiredTierSets[tierId].has(key);
    return matchesLegacyTier(name, tierId);
  }

  const commaNamesSet = new Set();
  [JOURNAL_TIERS, RETIRED_VISIBLE_TIERS, LEGACY_JOURNAL_TIERS].forEach(list => {
    list.forEach(tier => {
      (tier.names || []).forEach(n => { if (String(n).includes(',')) commaNamesSet.add(String(n).trim()); });
      (tier.suggested || []).forEach(n => { if (String(n).includes(',')) commaNamesSet.add(String(n).trim()); });
    });
  });
  JOURNAL_ALIAS_PAIRS.forEach(pair => {
    if (String(pair[0]).includes(',')) commaNamesSet.add(String(pair[0]).trim());
    if (String(pair[1]).includes(',')) commaNamesSet.add(String(pair[1]).trim());
  });
  KNOWN_STANDALONE_JOURNALS.forEach(n => {
    if (String(n).includes(',')) commaNamesSet.add(String(n).trim());
  });
  const COMMA_CONTAINING_NAMES = Array.from(commaNamesSet).sort((a, b) => b.length - a.length || a.localeCompare(b));

  function namesContainingComma() {
    return COMMA_CONTAINING_NAMES.slice();
  }

  global.XINZHI_JOURNAL_TIERS = {
    normalizeJournalName,
    tiers: JOURNAL_TIERS,
    LEGACY: LEGACY_JOURNAL_TIERS,
    legacyTiers: LEGACY_JOURNAL_TIERS,
    RETIRED_VISIBLE_TIERS,
    KNOWN_STANDALONE_JOURNALS: KNOWN_STANDALONE_JOURNALS.slice(),
    aliases: JOURNAL_ALIASES,
    tierOfName,
    legacyTierOfName,
    canonName,
    aliasesOf,
    namesContainingComma,
    isSuggestedName,
    namesInTier,
    namesInLegacyTier,
    isLegacyTierId,
    isVisibleTierId,
    isRetiredVisibleTierId,
    legacyTierDef,
    retiredTierDef,
    matchesLegacyTier,
    matchesTierFilter
  };
})(typeof window !== 'undefined' ? window : globalThis);
