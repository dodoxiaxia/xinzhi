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
      id: 'tier1',
      short: '一梯队',
      title: '第一梯队',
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
      id: 'tier2',
      short: '二梯队',
      title: '第二梯队',
      names: [
        'European Heart Journal',
        'JACC',
        'Circulation',
        'JAMA Cardiology',
        'Nature Medicine'
      ],
      suggested: []
    },
    {
      id: 'cardioClinical',
      short: '临床',
      title: '心血管临床',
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
        'European Stroke Journal',
        // other-audit 归入心血管临床
        'Journal of NeuroInterventional Surgery'
      ],
      suggested: []
    },
    {
      id: 'generalMedicine',
      short: '综合',
      title: '综合医学',
      names: [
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
        'BMJ Open',
        // other-audit 归入综合医学
        'The Lancet Diabetes & Endocrinology',
        'The Lancet Global Health',
        'The Lancet Neurology',
        'The Lancet Public Health',
        'The Lancet Primary Care',
        'JAMA Health Forum',
        'NEJM Catalyst',
        '中华外科杂志',
        '中华结核和呼吸杂志',
        'Diagnostics',
        'JAMA Ophthalmology',
        'JAMA Surgery',
        'Journal of Clinical Medicine',
        '中华医学教育杂志',
        '中华普外科手术学杂志（电子版）',
        'Archivos de Bronconeumología',
        'European Journal of Clinical Nutrition',
        'Frontiers in Medicine',
        'JAMA Neurology',
        'JAMA Oncology',
        'JAMA Otolaryngology-Head & Neck Surgery',
        'JAMA Psychiatry',
        'Journal of Thoracic Disease',
        'Leukemia',
        'Medicina',
        'Medicine',
        'npj Gut and Liver',
        'npj Health Systems',
        'Postgraduate Medical Journal',
        'The Lancet Healthy Longevity',
        'The Lancet Rheumatology',
        '中华传染病杂志',
        '中华健康管理学杂志',
        '中华儿科杂志',
        '中华口腔医学杂志',
        '中华围产医学杂志',
        '中华放射肿瘤学杂志',
        '中华消化外科杂志',
        '中华病理学杂志',
        '中华眼科杂志',
        '中华精神科杂志',
        '中华胸部外科电子杂志',
        '中华腔镜泌尿外科杂志（电子版）',
        '中华药械研究与临床',
        '中华行为医学与脑科学杂志',
        '中国卫生政策研究',
        '中国小儿急救医学',
        '国际麻醉学与复苏杂志'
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
        'Digital Health',
        // other-audit 归入 AI
        'Intelligent Systems with Applications',
        'Nature Computational Science',
        'Computers in Biology and Medicine',
        'Information Fusion',
        'International Journal of Telemedicine and Applications',
        'Neural Computing and Applications',
        'Science Robotics',
        '中国科学：信息科学',
        '计算机辅助设计与图形学学报'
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
        'American Journal of Physiology - Heart and Circulatory Physiology',
        // 原综合科学档并入
        'Nature Communications',
        'Scientific Reports',
        'Science Advances',
        'PNAS',
        // other-audit 归入基础与转化
        'Nature Biomedical Engineering',
        'Nature Reviews Psychology',
        'Nature Cancer',
        'Nature Reviews Bioengineering',
        'Cell Reports Medicine',
        'Nature Methods',
        'Nature Reviews Cancer',
        'Nature Reviews Gastroenterology & Hepatology',
        'Nature Biotechnology',
        'Nature Human Behaviour',
        'Nature Reviews Neurology',
        'eLife',
        'Frontiers in Physiology',
        'Life',
        'National Science Review',
        'Nature Electronics',
        'Nature Materials',
        'Nature Mental Health',
        'Nature Metabolism',
        'Nature Microbiology',
        'Nature Protocols',
        'Nature Reviews Clinical Oncology',
        'Nature Reviews Urology',
        'PNAS Nexus'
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
        'Springer图书',
        // other-audit 归入非期刊
        'AI Agent Trends',
        'AI Co-Clinician',
        'Clinician of the Future',
        'State of Generative AI',
        '医学信息学研究稿'
      ],
      suggested: []
    },
    {
      id: 'other',
      short: '其他',
      title: '其他期刊',
      names: [
        'Arabian Journal for Science and Engineering',
        'Technological Forecasting and Social Change',
        'Unknown'
      ],
      suggested: []
    }
  ];

  // 退役可见档：仅用于兼容已发出的旧链接（如 ?jtier=review、?jtier=flagship&jvis=1、?jtier=generalScience），不在顶栏渲染。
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
    },
    {
      id: 'generalScience',
      short: '综科',
      title: '综合科学（旧链接）',
      names: [
        'Nature',
        'Science',
        'Nature Communications',
        'Scientific Reports',
        'Science Advances',
        'PNAS'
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
    ['Lancet Primary Care', 'The Lancet Primary Care'],
    ['Lancet Rheumatology', 'The Lancet Rheumatology'],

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
    ['PNAS-current', 'PNAS'],

    // 同步 enrich_metadata.py 无歧义缩写与中英双语别名
    ['NEJM Catal Innov Care Deliv', 'NEJM Catalyst'],
    ['NEJM Catalyst Innovations in Care Delivery', 'NEJM Catalyst'],
    ['Lancet Diabetes & Endocrinology', 'The Lancet Diabetes & Endocrinology'],
    ['Lancet Diabetes Endocrinol', 'The Lancet Diabetes & Endocrinology'],
    ['Lancet Global Health', 'The Lancet Global Health'],
    ['Lancet Glob Health', 'The Lancet Global Health'],
    ['Lancet Neurology', 'The Lancet Neurology'],
    ['Lancet Neurol', 'The Lancet Neurology'],
    ['Lancet Public Health', 'The Lancet Public Health'],
    ['Lancet Healthy Longevity', 'The Lancet Healthy Longevity'],
    ['Nat Biomed Eng', 'Nature Biomedical Engineering'],
    ['Nat Biotechnol', 'Nature Biotechnology'],
    ['Nat Cancer', 'Nature Cancer'],
    ['Nat Comput Sci', 'Nature Computational Science'],
    ['Nat Electron', 'Nature Electronics'],
    ['Nat Hum Behav', 'Nature Human Behaviour'],
    ['Nat Mater', 'Nature Materials'],
    ['Nat Ment Health', 'Nature Mental Health'],
    ['Nat Metab', 'Nature Metabolism'],
    ['Nat Methods', 'Nature Methods'],
    ['Nat Microbiol', 'Nature Microbiology'],
    ['Nat Protoc', 'Nature Protocols'],
    ['Nat Rev Bioeng', 'Nature Reviews Bioengineering'],
    ['Nat Rev Cancer', 'Nature Reviews Cancer'],
    ['Nat Rev Clin Oncol', 'Nature Reviews Clinical Oncology'],
    ['Nat Rev Gastroenterol Hepatol', 'Nature Reviews Gastroenterology & Hepatology'],
    ['Nat Rev Neurol', 'Nature Reviews Neurology'],
    ['Nat Rev Psychol', 'Nature Reviews Psychology'],
    ['Nat Rev Urol', 'Nature Reviews Urology'],
    ['Sci Robot', 'Science Robotics'],
    ['JAMA Surg', 'JAMA Surgery'],
    ['JAMA Ophthalmol', 'JAMA Ophthalmology'],
    ['JAMA Neurol', 'JAMA Neurology'],
    ['JAMA Oncol', 'JAMA Oncology'],
    ['JAMA Otolaryngol Head Neck Surg', 'JAMA Otolaryngology-Head & Neck Surgery'],
    ['Cell Rep Med', 'Cell Reports Medicine'],
    ['J Neurointerv Surg', 'Journal of NeuroInterventional Surgery'],
    ['Natl Sci Rev', 'National Science Review'],
    ['Comput Biol Med', 'Computers in Biology and Medicine'],
    ['Eur J Clin Nutr', 'European Journal of Clinical Nutrition'],
    ['J Clin Med', 'Journal of Clinical Medicine'],
    ['J Thorac Dis', 'Journal of Thoracic Disease'],
    ['Postgrad Med J', 'Postgraduate Medical Journal'],
    ['Arch Bronconeumol', 'Archivos de Bronconeumología'],
    ['Archivos de Bronconeumologia', 'Archivos de Bronconeumología'],
    ['Medicine (Baltimore)', 'Medicine'],
    ['Medicina (Kaunas)', 'Medicina'],
    ['Diagnostics (Basel)', 'Diagnostics'],
    ['Life (Basel)', 'Life'],
    ['Zhonghua Wai Ke Za Zhi (中华外科杂志)', '中华外科杂志'],
    ['Zhonghua Wai Ke Za Zhi', '中华外科杂志'],
    ['Zhonghua Jie He He Hu Xi Za Zhi (中华结核和呼吸杂志)', '中华结核和呼吸杂志'],
    ['Zhonghua Jie He He Hu Xi Za Zhi', '中华结核和呼吸杂志'],
    ['Zhonghua Er Ke Za Zhi (中华儿科杂志)', '中华儿科杂志'],
    ['Zhonghua Er Ke Za Zhi', '中华儿科杂志'],
    ['Zhonghua Kou Qiang Yi Xue Za Zhi (中华口腔医学杂志)', '中华口腔医学杂志'],
    ['Zhonghua Kou Qiang Yi Xue Za Zhi', '中华口腔医学杂志'],
    ['Zhonghua Wei Chan Yi Xue Za Zhi (中华围产医学杂志)', '中华围产医学杂志'],
    ['Zhonghua Wei Chan Yi Xue Za Zhi', '中华围产医学杂志'],
    ['Zhonghua Chuan Ran Bing Za Zhi (中华传染病杂志)', '中华传染病杂志'],
    ['Zhonghua Chuan Ran Bing Za Zhi', '中华传染病杂志'],
    ['Zhonghua Bing Li Xue Za Zhi (中华病理学杂志)', '中华病理学杂志'],
    ['Zhonghua Bing Li Xue Za Zhi', '中华病理学杂志'],
    ['Zhonghua Yan Ke Za Zhi (中华眼科杂志)', '中华眼科杂志'],
    ['Zhonghua Yan Ke Za Zhi', '中华眼科杂志'],
    ['Zhonghua Jing Shen Ke Za Zhi (中华精神科杂志)', '中华精神科杂志'],
    ['Zhonghua Jing Shen Ke Za Zhi', '中华精神科杂志'],
    ['Zhonghua Fang She Zhong Liu Xue Za Zhi (中华放射肿瘤学杂志)', '中华放射肿瘤学杂志'],
    ['Zhonghua Fang She Zhong Liu Xue Za Zhi', '中华放射肿瘤学杂志'],
    ['Zhonghua Xiao Hua Wai Ke Za Zhi (中华消化外科杂志)', '中华消化外科杂志'],
    ['Zhonghua Xiao Hua Wai Ke Za Zhi', '中华消化外科杂志'],
    ['Zhonghua Yi Xue Jiao Yu Za Zhi (中华医学教育杂志)', '中华医学教育杂志'],
    ['Zhonghua Yi Xue Jiao Yu Za Zhi', '中华医学教育杂志'],
    ['Zhonghua Jian Kang Guan Li Xue Za Zhi (中华健康管理学杂志)', '中华健康管理学杂志'],
    ['Zhonghua Jian Kang Guan Li Xue Za Zhi', '中华健康管理学杂志'],
    ['Zhonghua Xing Wei Yi Xue Yu Nao Ke Xue Za Zhi (中华行为医学与脑科学杂志)', '中华行为医学与脑科学杂志'],
    ['Zhonghua Xing Wei Yi Xue Yu Nao Ke Xue Za Zhi', '中华行为医学与脑科学杂志'],
    ['Scientia Sinica Informationis', '中国科学：信息科学'],
    ['中国科学(信息科学)', '中国科学：信息科学']
  ];
  const JOURNAL_ALIASES = Object.create(null);

  // <generated:journal-order>
  const JOURNAL_ORDER_META = {"Circulation":["Circulation",41.4],"JACC":["JACC",22.3],"JAMA Cardiology":["JAMA",15.2],"European Heart Journal":["European Heart Journal",43.5],"Circulation: Cardiovascular Interventions":["Circulation",7.2],"Circulation: Heart Failure":["Circulation",8.3],"Circulation: Genomic and Precision Medicine":["Circulation",6.1],"Circulation: Cardiovascular Imaging":["Circulation",9.1],"Circulation: Cardiovascular Quality and Outcomes":["Circulation",6.9],"JACC: Case Reports":["JACC",null],"JACC: Cardiovascular Interventions":["JACC",12.7],"JACC: Advances":["JACC",5.5],"JACC: Heart Failure":["JACC",11.9],"JACC: Cardiovascular Imaging":["JACC",19],"JACC: Clinical Electrophysiology":["JACC",7.2],"JACC Asia":["JACC",6.1],"European Heart Journal - Cardiovascular Imaging":["European Heart Journal",6.1],"European Heart Journal - Cardiovascular Pharmacotherapy":["European Heart Journal",8.2],"European Heart Journal Supplements":["European Heart Journal",2.7],"Heart Rhythm":["Heart Rhythm",7.0],"Heart Rhythm O2":["Heart Rhythm",2.8],"Journal of the American Heart Association":["Journal of the American Heart Association",6.0],"Heart":["BMJ",4.5],"Europace":["Europace",10.2],"Nature Reviews Cardiology":["Nature",50.2],"Stroke":["Stroke",11.1],"Cardiovascular Diabetology":["Cardiovascular Diabetology",15.6],"Journal of Cardiovascular Electrophysiology":["Journal of Cardiovascular Electrophysiology",2.4],"European Journal of Heart Failure":["European Journal of Heart Failure",10.7],"Hypertension":["Hypertension",9.8],"Circulation: Arrhythmia and Electrophysiology":["Circulation",9.3],"Catheterization and Cardiovascular Interventions":["Catheterization and Cardiovascular Interventions",1.9],"American Journal of Cardiology":["American Journal of Cardiology",2.5],"Heart, Lung and Circulation":["Heart, Lung and Circulation",2.5],"International Journal of Cardiology":["International Journal of Cardiology",3.3],"Frontiers in Cardiovascular Medicine":["Frontiers in Cardiovascular Medicine",3.0],"EuroIntervention":["EuroIntervention",9.2],"European Journal of Preventive Cardiology":["European Journal of Preventive Cardiology",10.0],"American Heart Journal":["American Heart Journal",3.4],"Cardiovascular Revascularization Medicine":["Cardiovascular Revascularization Medicine",2.3],"Progress in Cardiovascular Diseases":["Progress in Cardiovascular Diseases",10.6],"Atherosclerosis":["Atherosclerosis",7.1],"Journal of the American Society of Echocardiography":["Journal of the American Society of Echocardiography",8.3],"Open Heart":["BMJ",3.1],"Clinical Research in Cardiology":["Clinical Research in Cardiology",3.4],"Journal of Stroke and Cerebrovascular Diseases":["Journal of Stroke and Cerebrovascular Diseases",2.1],"Circulation Journal":["Circulation Journal",5.8],"Journal of Hypertension":["Journal of Hypertension",5.7],"Stroke: Vascular and Interventional Neurology":["Stroke",3.1],"中华心血管病杂志":["中华系列",null],"European Heart Journal: Acute Cardiovascular Care":["European Heart Journal",7.8],"Global Heart":["Global Heart",5.7],"Journal of Cardiac Failure":["Journal of Cardiac Failure",10.0],"Journal of Thoracic and Cardiovascular Surgery":["Journal of Thoracic and Cardiovascular Surgery",4.7],"ESC Heart Failure":["ESC Heart Failure",3.8],"Hypertension Research":["Hypertension Research",5.0],"Journal of Cardiovascular Computed Tomography":["Journal of Cardiovascular Computed Tomography",5.4],"Clinical Cardiology":["Clinical Cardiology",2.8],"Trends in Cardiovascular Medicine":["Trends in Cardiovascular Medicine",8.6],"American Journal of Hypertension":["American Journal of Hypertension",2.9],"Canadian Journal of Cardiology":["Canadian Journal of Cardiology",5.7],"Journal of Arrhythmia":["Journal of Arrhythmia",1.9],"BMC Cardiovascular Disorders":["BMC Cardiovascular Disorders",3.1],"European Heart Journal - Quality of Care and Clinical Outcomes":["European Heart Journal",5.6],"Journal of Cardiovascular Magnetic Resonance":["Journal of Cardiovascular Magnetic Resonance",5.0],"Pacing and Clinical Electrophysiology":["Pacing and Clinical Electrophysiology",1.3],"Radiology: Cardiothoracic Imaging":["Radiology",4.5],"Stroke and Vascular Neurology":["BMJ",4.8],"npj Cardiovascular Health":["npj",null],"实用心脑肺血管病杂志":["实用心脑肺血管病杂志",null],"IJC Heart & Vasculature":["International Journal of Cardiology",2.9],"Journal of Human Hypertension":["Journal of Human Hypertension",3.3],"International Journal of Stroke":["International Journal of Stroke",6.9],"European Journal of Cardio-Thoracic Surgery":["European Journal of Cardio-Thoracic Surgery",3.5],"Journal of Stroke":["Journal of Stroke",11.0],"European Stroke Journal":["European Stroke Journal",5.2],"The Lancet":["The Lancet",109.0],"New England Journal of Medicine":["NEJM",85.0],"JAMA":["JAMA",65.4],"The BMJ":["BMJ",55.1],"Nature Medicine":["Nature",52.3],"JAMA Network Open":["JAMA",11.7],"JAMA Internal Medicine":["JAMA",26.3],"Annals of Internal Medicine":["Annals of Internal Medicine",17.3],"eClinicalMedicine":["The Lancet",12.8],"Communications Medicine":["Communications",7.4],"Nature Health":["Nature",null],"NEJM Evidence":["NEJM",11.6],"PLOS Medicine":["PLOS",9.9],"中国全科医学":["中国全科医学",null],"BMJ Evidence-Based Medicine":["BMJ",12.7],"中华内科杂志":["中华系列",null],"中华医学杂志":["中华系列",null],"BMJ Medicine":["BMJ",9.4],"BMC Medicine":["BMC Medicine",8.7],"Medical Journal of Australia":["Medical Journal of Australia",7.0],"BMJ Open":["BMJ",2.5],"NEJM AI":["NEJM",null],"The Lancet Digital Health":["The Lancet",25.7],"npj Digital Medicine":["npj",18.0],"Nature Machine Intelligence":["Nature",29.8],"JMIR":["JMIR",8.2],"JMIR AI":["JMIR",6.1],"JMIR Biomedical Engineering":["JMIR",null],"JMIR Medical Informatics":["JMIR",5],"Journal of the American Medical Informatics Association":["JAMIA",7.1],"European Heart Journal - Digital Health":["European Heart Journal",5.3],"BMJ Digital Health & AI":["BMJ",null],"npj Artificial Intelligence":["npj",null],"International Journal of Medical Informatics":["International Journal of Medical Informatics",5.0],"BMC Medical Informatics and Decision Making":["BMC Medical Informatics and Decision Making",5.5],"Frontiers in Digital Health":["Frontiers in Digital Health",5.2],"Intelligent Medicine":["Intelligent Medicine",7.8],"Informatics in Medicine Unlocked":["Informatics in Medicine Unlocked",null],"Journal of Biomedical Informatics":["Journal of Biomedical Informatics",5.9],"Journal of Imaging Informatics in Medicine":["Journal of Imaging Informatics in Medicine",3.1],"Artificial Intelligence":["Artificial Intelligence",4.7],"PLOS Digital Health":["PLOS",7.7],"JAMIA Open":["JAMIA",4.7],"Radiology: Artificial Intelligence":["Radiology",20.1],"Artificial Intelligence in Medicine":["Artificial Intelligence in Medicine",7.8],"BMJ Health & Care Informatics":["BMJ",6.2],"JMIR Cardio":["JMIR",2.4],"Cardiovascular Digital Health Journal":["Cardiovascular Digital Health Journal",3.6],"Digital Health":["Digital Health",3.9],"Circulation Research":["Circulation",18],"JACC: Basic to Translational Science":["JACC",8.4],"Cardiovascular Research":["Cardiovascular Research",12.5],"Nature Cardiovascular Research":["Nature",12.6],"Arteriosclerosis, Thrombosis, and Vascular Biology":["Arteriosclerosis, Thrombosis, and Vascular Biology",8.8],"American Journal of Physiology - Heart and Circulatory Physiology":["American Journal of Physiology - Heart and Circulatory Physiology",3.9],"Nature":["Nature",56.1],"Science":["Science",47.3],"Nature Communications":["Nature",18.1],"Scientific Reports":["Scientific Reports",4.9],"Science Advances":["Science",13.9],"PNAS":["PNAS",9.5],"Nature Biomedical Engineering":["Nature",26.3],"npj Health Systems":["npj",null],"Nature Reviews Psychology":["Nature",22],"Nature Cancer":["Nature",28],"Intelligent Systems with Applications":["Intelligent Systems with Applications",5.5],"The Lancet Diabetes & Endocrinology":["The Lancet",36.3],"The Lancet Global Health":["The Lancet",22.5],"The Lancet Neurology":["The Lancet",54.6],"The Lancet Public Health":["The Lancet",26.5],"Nature Computational Science":["Nature",20.3],"Nature Reviews Bioengineering":["Nature",42.7],"The Lancet Primary Care":["The Lancet",null],"Cell Reports Medicine":["Cell Reports Medicine",14.0],"JAMA Health Forum":["JAMA",12.5],"Journal of NeuroInterventional Surgery":["BMJ",4.5],"Nature Methods":["Nature",28.2],"Nature Reviews Cancer":["Nature",60.7],"Nature Reviews Gastroenterology & Hepatology":["Nature",57.5],"NEJM Catalyst":["NEJM",4.4],"中华外科杂志":["中华系列",null],"中华结核和呼吸杂志":["中华系列",null],"Diagnostics":["Diagnostics",3.8],"JAMA Ophthalmology":["JAMA",10.5],"JAMA Surgery":["JAMA",15.6],"Journal of Clinical Medicine":["Journal of Clinical Medicine",3.3],"Nature Biotechnology":["Nature",44.5],"Nature Human Behaviour":["Nature",18.8],"Nature Reviews Neurology":["Nature",36.9],"中华医学教育杂志":["中华系列",null],"中华普外科手术学杂志（电子版）":["中华系列",null],"Archivos de Bronconeumología":["Archivos de Bronconeumología",8.7],"Computers in Biology and Medicine":["Computers in Biology and Medicine",null],"eLife":["eLife",null],"European Journal of Clinical Nutrition":["European Journal of Clinical Nutrition",3.2],"Frontiers in Medicine":["Frontiers in Medicine",3.6],"Frontiers in Physiology":["Frontiers in Physiology",4.3],"Information Fusion":["Information Fusion",17.4],"International Journal of Telemedicine and Applications":["International Journal of Telemedicine and Applications",2.2],"JAMA Neurology":["JAMA",23.6],"JAMA Oncology":["JAMA",23.9],"JAMA Otolaryngology-Head & Neck Surgery":["JAMA",7],"JAMA Psychiatry":["JAMA",18],"Journal of Thoracic Disease":["Journal of Thoracic Disease",2.3],"Leukemia":["Leukemia",8.8],"Life":["Life",3.9],"Medicina":["Medicina",2.9],"Medicine":["Medicine",2],"National Science Review":["National Science Review",18.1],"Nature Electronics":["Nature",42.3],"Nature Materials":["Nature",38],"Nature Mental Health":["Nature",9.3],"Nature Metabolism":["Nature",27.5],"Nature Microbiology":["Nature",18.7],"Nature Protocols":["Nature",18.4],"Nature Reviews Clinical Oncology":["Nature",94.6],"Nature Reviews Urology":["Nature",13.6],"Neural Computing and Applications":["Neural Computing and Applications",null],"npj Gut and Liver":["npj",null],"PNAS Nexus":["PNAS",4.8],"Postgraduate Medical Journal":["Postgraduate Medical Journal",3.7],"Science Robotics":["Science",25.5],"The Lancet Healthy Longevity":["The Lancet",20.5],"The Lancet Rheumatology":["The Lancet",29.5],"中华传染病杂志":["中华系列",null],"中华健康管理学杂志":["中华系列",null],"中华儿科杂志":["中华系列",null],"中华口腔医学杂志":["中华系列",null],"中华围产医学杂志":["中华系列",null],"中华放射肿瘤学杂志":["中华系列",null],"中华消化外科杂志":["中华系列",null],"中华病理学杂志":["中华系列",null],"中华眼科杂志":["中华系列",null],"中华精神科杂志":["中华系列",null],"中华胸部外科电子杂志":["中华系列",null],"中华腔镜泌尿外科杂志（电子版）":["中华系列",null],"中华药械研究与临床":["中华系列",null],"中华行为医学与脑科学杂志":["中华系列",null],"中国卫生政策研究":["中国卫生政策研究",null],"中国小儿急救医学":["中国小儿急救医学",null],"中国科学：信息科学":["中国科学：信息科学",null],"国际麻醉学与复苏杂志":["国际麻醉学与复苏杂志",null],"计算机辅助设计与图形学学报":["计算机辅助设计与图形学学报",null]};
  // </generated:journal-order>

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

  // 按 config/journal-if-2025.json（family 与 2025 JCR IF）在注册时确定各有序档内部顺序；
  // 家族 IF 取该家族在 JOURNAL_ORDER_META 中全部成员（跨所有档，含 tier1/tier2）的最大非 null IF。
  const ORDERED_TIER_IDS = new Set(['cardioClinical', 'generalMedicine', 'ai', 'basicTranslational']);
  const orderMetaByKey = Object.create(null);
  const globalFamilyMaxIf = Object.create(null);
  Object.keys(JOURNAL_ORDER_META).forEach(name => {
    const meta = JOURNAL_ORDER_META[name];
    const key = normalizeJournalName(name);
    if (key) orderMetaByKey[key] = meta;
    if (!meta) return;
    const family = (typeof meta[0] === 'string' && meta[0]) ? meta[0] : name;
    const rawIf = meta[1];
    if (typeof rawIf === 'number' && Number.isFinite(rawIf)) {
      if (!Object.prototype.hasOwnProperty.call(globalFamilyMaxIf, family) || rawIf > globalFamilyMaxIf[family]) {
        globalFamilyMaxIf[family] = rawIf;
      }
    }
  });

  function codeUnitCompare(a, b) {
    return a < b ? -1 : a > b ? 1 : 0;
  }

  function sortTierNamesByFamilyAndIf(names) {
    const entries = dedupeNames(names).map(name => {
      const key = normalizeJournalName(name);
      const canon = canonKeys[key] || name;
      const meta = orderMetaByKey[key];
      const family = (meta && typeof meta[0] === 'string' && meta[0]) ? meta[0] : canon;
      const rawIf = meta ? meta[1] : null;
      const jif = (typeof rawIf === 'number' && Number.isFinite(rawIf)) ? rawIf : null;
      return { name: canon, family, jif };
    });
    entries.sort((a, b) => {
      const famIfA = Object.prototype.hasOwnProperty.call(globalFamilyMaxIf, a.family) ? globalFamilyMaxIf[a.family] : null;
      const famIfB = Object.prototype.hasOwnProperty.call(globalFamilyMaxIf, b.family) ? globalFamilyMaxIf[b.family] : null;
      if (famIfA !== famIfB) {
        if (famIfA === null) return 1;
        if (famIfB === null) return -1;
        return famIfB - famIfA;
      }
      const famCmp = codeUnitCompare(a.family, b.family);
      if (famCmp !== 0) return famCmp;
      if (a.jif !== b.jif) {
        if (a.jif === null) return 1;
        if (b.jif === null) return -1;
        return b.jif - a.jif;
      }
      return codeUnitCompare(a.name, b.name);
    });
    return entries.map(e => e.name);
  }

  JOURNAL_TIERS.forEach(tier => {
    if (ORDERED_TIER_IDS.has(tier.id)) {
      tier.names = sortTierNamesByFamilyAndIf(tier.names);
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
    orderMeta: JOURNAL_ORDER_META,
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
