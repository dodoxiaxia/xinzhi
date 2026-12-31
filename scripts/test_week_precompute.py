import copy,datetime as dt,io,json,tempfile,unittest,urllib.error
from pathlib import Path
from unittest.mock import patch
import week_precompute as w

CLOCK=dt.datetime(2026,10,7,9,tzinfo=dt.timezone.utc)
ABSTRACT=('METHODS: This randomized trial compared treatment and placebo in 120 patients. '
 'RESULTS: Events occurred in 12 patients with treatment and 24 with placebo. '
 'CONCLUSIONS: There was no significant difference in survival. Limitations included short follow-up.')
QUOTE='Events occurred in 12 patients with treatment and 24 with placebo.'

def paper(number=1,**extra):
 return dict(id='p'+str(number),pmid=str(number),doi='10.1234/'+str(number),title='A randomized clinical trial',date='2026-10-03',dateBasis='ArticleDate',datePrecision='day',clinicalTier='心血管旗舰顶刊',sourceId='pubmed-journal-fallback',summary=ABSTRACT,summary_truncated=False,**extra)
def tr():return {'title_zh':'一项随机临床试验','abstract_zh':'方法：随机试验比较治疗与安慰剂，纳入120例患者。结果：治疗组12例患者发生事件，安慰剂组24例。结论：生存无显著差异；局限为随访较短。'}
def ql():return {'title_zh':'一项随机临床试验','one_line':'生存无显著差异','design':'随机试验','findings':[{'text':'治疗组12例发生事件','quote':QUOTE},{'text':'安慰剂组24例发生事件','quote':QUOTE}],'limits':'随访较短','why_read':'了解摘要证据边界'}
def structure():return {k:{'text':'摘要未提供','quote':''} for k in w.STUDY_FIELDS}
def model_structure():return {k:{'text':'摘要未提供','quote_id':''} for k in w.STUDY_FIELDS}

class SelectionTests(unittest.TestCase):
 def test_editorial_title_matches_identity_and_original_title_hash(self):
  p=paper();zh='一项随机临床试验'
  entry={'paperID':w.identity(p),'pmid':p['pmid'],'sourceTitle':p['title'],'sourceTitleHash':w.hashlib.sha256(p['title'].encode()).hexdigest(),'titleZh':zh,'origin':'codex-editorial-translation'}
  registry={'entries':{w.identity(p):entry}}
  self.assertEqual(w.editorial_title(p,registry),zh)
  self.assertEqual(w.editorial_title(dict(p,title=p['title']+' correction'),registry),'')
  self.assertEqual(w.editorial_title(dict(p,pmid='999'),registry),'')
  self.assertEqual(w.editorial_title(dict(p,doi='10.1234/other'),registry),'')
  bad=copy.deepcopy(registry);bad['entries'][w.identity(p)]['sourceTitleHash']='wrong'
  self.assertEqual(w.editorial_title(p,bad),'')
 def test_editorial_titles_fill_only_missing_and_do_not_change_model_cache(self):
  selected,window=w.select([paper()],CLOCK);p=selected[0];cache={'entries':{}}
  entry={'paperID':w.identity(p),'pmid':p['pmid'],'sourceTitle':p['title'],'sourceTitleHash':w.hashlib.sha256(p['title'].encode()).hexdigest(),'titleZh':'一项随机临床试验','origin':'codex-editorial-translation'}
  registry={'entries':{w.identity(p):entry}};before=copy.deepcopy(cache)
  b=w.board(selected,window,cache,{'paidRequests':0},{},registry)
  self.assertEqual(b['coverage'],{'title':1,'translate':0,'study':0,'quicklook':0});self.assertEqual(cache,before);self.assertEqual(b['items'][0]['generationMeta'],{})
  old='随机临床试验的原有译名';b=w.board(selected,window,cache,{}, {p['paperID']:old},registry)
  self.assertEqual(b['items'][0]['titleZh'],old)
 def test_strict_dates_and_future(self):
  bad=['2026-02-29','2026-10','2026-10-08','2026-09-30','2026-10-07T10:00:00Z','2026-10-01T00:00:00']
  for raw in bad:
   p=paper();p['date']=raw;self.assertEqual(w.select([p],CLOCK)[0],[],raw)
  p=paper();p['date']='2026-09-30T16:00:00Z';self.assertEqual(w.select([p],CLOCK)[0][0]['date'],'2026-10-01')
  for basis in ('published-print',None,'RSS updated'):
   p=paper();p['dateBasis']=basis;self.assertEqual(w.select([p],CLOCK)[0],[])
 def test_quality_no_old_low_relevance_or_partial_padding(self):
  rows=[paper(n) for n in range(1,29)]
  for n,p in enumerate(rows):p['title']='A randomized clinical trial '+chr(65+n//26)+chr(65+n%26)
  rows[0]['date']='2026-09-30';rows[1]['summary_truncated']=True
  rows[2]['title']='Correction: trial';rows[3]['clinicalTier']='前沿大模型与科技';rows[3]['title']='Enterprise partnership news'
  selected,window=w.select(rows,CLOCK);self.assertEqual(len(selected),24);self.assertNotIn('p1',[p['id'] for p in selected]);self.assertEqual(window['eligible'],24)
  selected,window=w.select(rows[:4],CLOCK);self.assertEqual(len(selected),0);self.assertTrue(window['shortfallReason'])
 def test_deduplicates_doi_pmid_title_bridge(self):
  a=paper();b=paper(2);b.update(doi='',title='Different title',pmid='1')
  c=paper(3);c.update(doi='10.1234/2',pmid='2',title='Different title')
  rows=[a,b,c];snapshot=copy.deepcopy(rows);selected,window=w.select(rows,CLOCK)
  self.assertEqual(len(selected),1);self.assertEqual(window['excluded']['duplicates'],2);self.assertEqual(rows,snapshot)
 def test_four_categories_not_filled_with_irrelevant(self):
  a=paper();b=paper(2);b.update(title='Cancer treatment randomized trial',clinicalTier='顶级综合与科学')
  c=paper(3);c.update(title='AI-assisted clinical diagnosis',clinicalTier='AI医疗与数字医学')
  d=paper(4);d.update(title='Large language models discover optimization heuristics',clinicalTier='前沿大模型与科技')
  selected,win=w.select([a,b,c,d],CLOCK);self.assertEqual(set(p['weeklyCategory'] for p in selected),set(w.CATEGORIES))

class CacheAndBudgetTests(unittest.TestCase):
 def setUp(self):
  # These cases exercise local injected transports, not paid Actions dispatch.
  # The dedicated CI guard case below opts back into Actions explicitly.
  environment=patch.dict(w.os.environ,{'GITHUB_ACTIONS':''})
  environment.start();self.addCleanup(environment.stop)
  self.p=w.select([paper()],CLOCK)[0][0]
 def test_translation_numbers_occurrences_and_quotes_are_strict(self):
  self.assertEqual(w.validate('translate',tr(),self.p),tr());self.assertEqual(w.validate('quicklook',ql(),self.p),ql())
  for task,value in [('translate',dict(tr(),abstract_zh=tr()['abstract_zh'].replace('120','121'))),('translate',dict(tr(),abstract_zh=tr()['abstract_zh']+'120')),('quicklook',dict(ql(),findings=[{'text':'999例','quote':QUOTE},ql()['findings'][1]]))]:
   with self.assertRaises(ValueError):w.validate(task,value,self.p)
  bad=structure();bad['results']={'text':'12例','quote':'Invented English evidence'}
  with self.assertRaises(ValueError):w.validate('study',bad,self.p)
 def test_cache_key_changes_with_source_prompt_model(self):
  cache={'entries':{}};key=w.cache_key(self.p,'translate','model-v1');w.store(cache,self.p,'translate',tr(),'model-v1','2026-10-07','fixture')
  self.assertIsNotNone(w.find(cache,self.p,'translate')[0]);changed=dict(self.p,sourceHash='new');self.assertNotEqual(key,w.cache_key(changed,'translate','model-v1'));self.assertIsNone(w.find(cache,changed,'translate')[0]);self.assertNotEqual(key,w.cache_key(self.p,'translate','model-v2'))
  with patch.object(w,'PROMPT_VERSION','new'):self.assertIsNone(w.find(cache,self.p,'translate')[0])
 def test_budget_precharged_failed_attempt_keeps_sibling_and_pauses_that_task(self):
  with tempfile.TemporaryDirectory() as d:
   cp=Path(d)/'cache.json';lp=Path(d)/'ledger.json';cache={'entries':{}};ledger={'days':{}};calls=[]
   def transport(url,payload=None):
    calls.append(payload)
    if payload is None:
     return {'tr':dict(tr(),model='existing',generatedAt='2026-10-07',validationVersion=2,sourceFingerprint=self.p['sourceHash'])} if 'task=translate' in url else {'found':False}
    disk=json.loads(lp.read_text());row=next(iter(disk['days'].values()))['requests'][-1]
    self.assertEqual(row['status'],'started')
    if 'task' in payload:self.assertEqual(row['task'],payload['task'])
    if payload.get('task')=='translate':return {'ok':True,'tr':dict(tr(),model='existing',generatedAt='2026-10-07',validationVersion=2,sourceFingerprint=self.p['sourceHash'])}
    if 'task' not in payload:return {'ql':dict(ql(),model='existing',generatedAt='2026-10-07')}
    raise w.Halt('http_429:provider_rate_limit')
   report=w.acquire_runtime([self.p],cache,cp,ledger,lp,8,True,transport)
   self.assertTrue(report['stopped']);self.assertEqual(report['blocker'],'http_429:provider_rate_limit');self.assertEqual(report['paidRequests'],1)
   self.assertTrue(w.find(cache,self.p,'translate')[0]);self.assertIsNone(w.find(cache,self.p,'study')[0]);self.assertEqual(json.loads(cp.read_text()),cache)
   self.assertNotIn('paused',ledger);self.assertEqual(ledger['pausedTasks'],{'study':'http_429:provider_rate_limit'})
   posted=lambda payload: payload.get('task') or 'quicklook'
   self.assertEqual([posted(payload) for payload in calls if payload],['study'])
   again=w.acquire_runtime([self.p],cache,cp,ledger,lp,8,True,transport)
   self.assertFalse(again['stopped']);self.assertTrue(w.find(cache,self.p,'quicklook')[0]);self.assertIsNone(w.find(cache,self.p,'study')[0])
   self.assertEqual([posted(payload) for payload in calls if payload],['study','quicklook'])
   def no_more(url,payload=None):
    if payload is not None:self.fail('study stays paused')
    return {'found':False}
   third=w.acquire_runtime([self.p],cache,cp,ledger,lp,8,True,no_more)
   self.assertFalse(third['stopped']);self.assertIsNone(w.find(cache,self.p,'study')[0]);self.assertEqual(ledger['pausedTasks'],{'study':'http_429:provider_rate_limit'})
 def test_daily_budget_never_exceeded_even_with_worker_retry(self):
  with tempfile.TemporaryDirectory() as d:
   cache={'entries':{}};ledger={'days':{}};posts=[]
   def transport(url,payload=None):
    if payload is None:return {'found':False}
    posts.append(payload);return {'tr':dict(tr(),model='existing',generatedAt='2026-10-07',validationVersion=2,sourceFingerprint=self.p['sourceHash'])}
   report=w.acquire_runtime([self.p],cache,Path(d)/'cache',ledger,Path(d)/'ledger',2,True,transport)
   self.assertEqual(len(posts),1);self.assertEqual(report['reservedModelAttempts'],2);self.assertEqual(report['blocker'],'existing_daily_attempt_budget_exhausted')
 def test_uncertain_started_request_is_never_retried_automatically(self):
  ledger={'days':{w.now().date().isoformat():{'reservedAttempts':2,'requests':[{'status':'started'}]}}}
  with tempfile.TemporaryDirectory() as d:
   report=w.acquire_runtime([self.p],{'entries':{}},Path(d)/'cache',ledger,Path(d)/'ledger',8,True,lambda *a:self.fail('must not call'))
   self.assertEqual(report['blocker'],'uncertain_prior_attempt')
 def test_runtime_source_fingerprint_mismatch_is_not_reused(self):
  self.assertIsNone(w.runtime_value('translate',{'tr':dict(tr(),validationVersion=2,sourceFingerprint='wrong')},self.p))
 def test_study_pause_leaves_translation_and_quicklook_runnable(self):
  cache={'entries':{}};ledger={'days':{}};calls=[]
  other=dict(self.p,paperID='doi:10.1234/other',id='p2',doi='10.1234/other',pmid='9',title='A randomized clinical trial B')
  other['sourceHash']=w.text_hash(other['title'],other['abstract'])
  def model(public):
   calls.append(list(public['missingTasks']))
   if public['missingTasks']==['study']:raise w.Halt('provider_http_403')
   if 'study' in public['missingTasks']:return {'translate':tr(),'study':{'wrong':'field'},'quicklook':ql()}
   return {'translate':tr(),'quicklook':ql()}
  with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
   first=w.configured_batch([self.p,other],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,model)
   self.assertTrue(first['stopped']);self.assertEqual(first['blocker'],'provider_http_403');self.assertEqual(calls,[['translate','study','quicklook'],['study']])
   self.assertNotIn('paused',ledger);self.assertEqual(ledger['pausedTasks'],{'study':'provider_http_403'})
   self.assertTrue(w.find(cache,self.p,'translate')[0]);self.assertTrue(w.find(cache,self.p,'quicklook')[0]);self.assertIsNone(w.find(cache,self.p,'study')[0])
   again=w.configured_batch([self.p,other],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,model)
   self.assertFalse(again['stopped']);self.assertEqual(calls[-1],['translate','quicklook'])
   self.assertTrue(w.find(cache,other,'translate')[0]);self.assertTrue(w.find(cache,other,'quicklook')[0]);self.assertIsNone(w.find(cache,other,'study')[0])
   self.assertEqual(ledger['pausedTasks'],{'study':'provider_http_403'})
 def test_configured_batch_one_call_covers_three_tasks_and_preserves_partial_on_403(self):
  cache={'entries':{}};ledger={'days':{}};calls=[]
  second=dict(self.p,paperID='doi:10.1234/2',id='p2',doi='10.1234/2',pmid='2')
  with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
   def call(public):
    calls.append(public);self.assertEqual(set(public),{'title','journal','abstract','evidence','missingTasks'})
    if len(calls)==2:raise w.Halt('provider_http_403')
    return {'translate':tr(),'study':model_structure(),'quicklook':ql()}
   report=w.configured_batch([self.p,second],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,call)
   self.assertTrue(report['stopped']);self.assertEqual(report['blocker'],'provider_http_403');self.assertEqual(len(calls),2)
   self.assertTrue(all(w.find(cache,self.p,t)[0] for t in w.TASKS));self.assertNotIn('fixture-secret',json.dumps(cache)+json.dumps(ledger))
   again=w.configured_batch([self.p,second],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,call)
   self.assertTrue(again['stopped']);self.assertEqual(len(calls),2)
 def test_configured_batch_invalid_sibling_does_not_destroy_successes(self):
  cache={'entries':{}};ledger={'days':{}}
  with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
   report=w.configured_batch([self.p],cache,Path(d)/'cache',ledger,Path(d)/'ledger',1,lambda public:{'translate':tr(),'study':{'wrong':'field'},'quicklook':ql()})
   # The one-call ceiling leaves no room for the retry; successes are kept.
   self.assertEqual(report['generatedTasks'],2);self.assertEqual(report['blocker'],'existing_daily_attempt_budget_exhausted');self.assertEqual(report['rejectedRequests'],1);self.assertNotIn('paused',ledger);self.assertEqual(next(iter(ledger['days'].values()))['requests'][0]['status'],'rejected');self.assertTrue(w.find(cache,self.p,'translate')[0]);self.assertTrue(w.find(cache,self.p,'quicklook')[0]);self.assertIsNone(w.find(cache,self.p,'study')[0])
   row=next(iter(ledger['days'].values()))['requests'][0]
   self.assertEqual(row['taskFailures'],{'study':'invalid_study_id'})
   self.assertEqual(row['taskDetails']['study']['where'],'validate')
   self.assertIn('wrong',row['taskDetails']['study']['raw'])
 def test_configured_rejection_records_quicklook_detail(self):
  cache={'entries':{}};ledger={'days':{}}
  bad=ql();bad['one_line']='纳入99例，未见差异。'
  result={'translate':tr(),'study':model_structure(),'quicklook':bad}
  with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
   report=w.configured_batch([self.p],cache,Path(d)/'cache',ledger,Path(d)/'ledger',1,lambda public:result)
   row=next(iter(ledger['days'].values()))['requests'][0]
   self.assertEqual(row['taskFailures'],{'quicklook':'numbers_not_in_abstract:99'})
   detail=row['taskDetails']['quicklook']
   self.assertEqual((detail['where'],detail['numbers']),('one_line',['99']))
   self.assertIn('99',detail['raw'])
   self.assertEqual(report['rejectedRequests'],1)
 def test_rejected_paper_is_not_paid_for_again_and_others_continue(self):
  cache={'entries':{}};ledger={'days':{}};calls=[]
  other=dict(self.p,paperID='doi:10.1234/other',sourceHash='b'*64)
  def model(public):
   calls.append((public['title'],public['missingTasks'],public.get('previousFailures')));return {'translate':tr(),'study':{'wrong':'field'},'quicklook':ql()}
  with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
   report=w.configured_batch([self.p,other],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,model)
   self.assertEqual(len(calls),4,'each paper: one call plus one retry, and a rejection does not stop the next paper');self.assertFalse(report['stopped'])
   first,retry=calls[0],calls[1]
   self.assertEqual(first[1],list(w.TASKS));self.assertIsNone(first[2])
   self.assertEqual(retry[1],['study'],'the retry asks only for the task that failed');self.assertEqual(set(retry[2]),{'study'})
   self.assertTrue(all(w.find(cache,self.p,t)[0] for t in ('translate','quicklook')),'valid sibling tasks are kept')
   again=w.configured_batch([self.p,other],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,model)
   self.assertEqual(len(calls),4,'a task rejected twice is not paid for again');self.assertEqual(again['skippedRejected'],2)
   for day in ledger['days'].values():
    for row in day['requests']:row['checkVersion']=w.EVIDENCE_CHECK_VERSION-1
   w.configured_batch([self.p,other],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,model)
   self.assertEqual(len(calls),8,'tasks rejected under older checks are retried')
 def test_retry_note_reaches_the_model_without_changing_the_system_prompt(self):
  note=w.retry_note({'study':'numbers_not_in_source:13','other':'x'})
  self.assertIn('study: numbers_not_in_source:13',note);self.assertNotIn('other',note)
 def test_old_rejections_without_task_detail_count_for_every_requested_task(self):
  ledger={'days':{'d':{'requests':[{'status':'rejected','checkVersion':w.EVIDENCE_CHECK_VERSION,'paperID':'p','sourceHash':'h','tasks':['translate','study']},
   {'status':'rejected','checkVersion':w.EVIDENCE_CHECK_VERSION,'paperID':'p','sourceHash':'h','tasks':list(w.TASKS),'taskFailures':{'study':'bad'}}]}}}
  counts=w.task_rejections(ledger)
  self.assertEqual((counts[('p','h','translate')],counts[('p','h','study')],counts[('p','h','quicklook')]),(1,2,0))
 def test_runtime_output_budget_prevents_second_task_after_translation(self):
  with tempfile.TemporaryDirectory() as d:
   cache={'entries':{}};ledger={'days':{}};posts=[]
   def transport(url,payload=None):
    if payload is None:return {'found':False}
    posts.append(payload);return {'tr':dict(tr(),model='existing',generatedAt='2026-10-07',validationVersion=2,sourceFingerprint=self.p['sourceHash'])}
   with patch.object(w,'MAX_DAILY_OUTPUT_TOKENS',9600):  # a ceiling below translate + study
    report=w.acquire_runtime([self.p],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,True,transport)
   self.assertEqual(len(posts),1);self.assertEqual(report['blocker'],'existing_daily_output_token_budget_exhausted');self.assertEqual(report['remainingOutputTokens'],600)
 def test_ephemeral_ci_paid_calls_fail_closed_before_configuration_or_network(self):
  with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'GITHUB_ACTIONS':'true'}):
   args=([self.p],{'entries':{}},Path(d)/'cache',{'days':{}},Path(d)/'ledger',8)
   runtime=w.acquire_runtime(*args,True,lambda *a:self.fail('no network'))
   configured=w.configured_batch(*args,lambda *a:self.fail('no model'))
   self.assertEqual(runtime['blocker'],'paid_ci_requires_durable_checkpoint');self.assertEqual(configured['blocker'],runtime['blocker'])
 def test_paid_batches_stop_at_utc_day_boundary(self):
  for provider in ('runtime','configured'):
   clock=[CLOCK];cache={'entries':{}};ledger={'days':{}};posts=[]
   second=dict(self.p,paperID='doi:10.1234/2',id='p2',doi='10.1234/2',pmid='2')
   def call(url_or_public,payload=None):
    if provider=='runtime' and payload is None:return {'found':False}
    posts.append(payload);clock[0]=CLOCK+dt.timedelta(days=1)
    return {'tr':dict(tr(),model='existing',generatedAt='2026-10-07',validationVersion=2,sourceFingerprint=self.p['sourceHash'])} if provider=='runtime' else {'translate':tr(),'study':model_structure(),'quicklook':ql()}
   with tempfile.TemporaryDirectory() as d,patch.object(w,'now',lambda:clock[0]),patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
    args=([self.p,second],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8)
    report=w.acquire_runtime(*args,True,call) if provider=='runtime' else w.configured_batch(*args,call)
    self.assertEqual(len(posts),1);self.assertEqual(report['blocker'],'utc_day_changed');self.assertEqual(set(ledger['days']),{'2026-10-07'})
 def test_configured_rejects_underreported_or_uncertain_ledger_before_call(self):
  for status,expected in [('validated','inconsistent_budget_accounting'),('failed_or_uncertain','uncertain_prior_attempt')]:
   daily={'reservedAttempts':0,'reservedOutputTokens':0,'requests':[{'status':status,'reservedAttempts':8,'reservedOutputTokens':9600}]}
   ledger={'days':{w.now().date().isoformat():daily}}
   with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
    report=w.configured_batch([self.p],{'entries':{}},Path(d)/'cache',ledger,Path(d)/'ledger',8,lambda *a:self.fail('must not call'))
    self.assertEqual(report['paidRequests'],0);self.assertEqual(report['blocker'],expected)
 def test_configured_rejects_incomplete_json_responses(self):
  for reason in ['length','content_filter','sensitive','network_error',None]:
   response=io.BytesIO(json.dumps({'choices':[{'finish_reason':reason,'message':{'content':json.dumps({'translate':tr(),'study':model_structure(),'quicklook':ql()})}}]}).encode())
   class Opener:
    def open(self,*args,**kwargs):return response
   with tempfile.TemporaryDirectory() as d,patch.object(w.urllib.request,'build_opener',return_value=Opener()),patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
    cache={'entries':{}};ledger={'days':{}}
    report=w.configured_batch([self.p],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8)
    self.assertFalse(report['stopped']);self.assertEqual(report['generatedTasks'],0);self.assertFalse(cache['entries'])
    self.assertGreaterEqual(report['paidRequests'],1);self.assertNotIn('pausedTasks',ledger)
    self.assertEqual(next(iter(ledger['days'].values()))['requests'][0]['status'],'rejected')
 def test_parse_failure_skips_one_paper_and_continues(self):
  cache={'entries':{}};ledger={'days':{}};calls=[]
  other=dict(self.p,paperID='doi:10.1234/other',id='p2',doi='10.1234/other',pmid='9',title='A randomized clinical trial B')
  other['sourceHash']=w.text_hash(other['title'],other['abstract'])
  def model(public):
   calls.append(public['title'])
   if public['title']==self.p['title']:raise w.Halt('model_output_invalid')
   return {'translate':tr(),'study':model_structure(),'quicklook':ql()}
  with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
   report=w.configured_batch([self.p,other],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,model)
   self.assertFalse(report['stopped']);self.assertIsNone(report['blocker']);self.assertNotIn('pausedTasks',ledger)
   self.assertGreaterEqual(report.get('skippedParseFailures',0),1)
   self.assertTrue(all(w.find(cache,other,t)[0] for t in w.TASKS))
   self.assertTrue(all(row['status']!='failed_or_uncertain' for day in ledger['days'].values() for row in day['requests']))
   again=w.configured_batch([self.p,other],cache,Path(d)/'cache',ledger,Path(d)/'ledger',8,model)
   self.assertFalse(again['stopped']);self.assertTrue(all(w.find(cache,other,t)[0] for t in w.TASKS))
 def test_legacy_parse_pause_still_blocks_until_retired(self):
  ledger={'days':{},'pausedTasks':{t:'model_output_invalid' for t in w.TASKS}}
  with tempfile.TemporaryDirectory() as d,patch.dict(w.os.environ,{'XINZHI_LLM_ENDPOINT':'https://model.fixture/api','XINZHI_LLM_MODEL':'existing','XINZHI_LLM_API_KEY':'fixture-secret'}):
   report=w.configured_batch([self.p],{'entries':{}},Path(d)/'cache',ledger,Path(d)/'ledger',8,lambda *a:self.fail('paused ledger must not call'))
   self.assertTrue(report['stopped']);self.assertEqual(report['blocker'],'model_output_invalid');self.assertEqual(report['paidRequests'],0)
 def test_identity_checked_source_hydration_preserves_real_publication_day(self):
  from hydrate_week_public_sources import fetch
  source={'resultList':{'result':[{'doi':self.p['doi'],'pmid':self.p['pmid'],'title':self.p['title'],'firstPublicationDate':'2026-09-17','abstractText':ABSTRACT}]}}
  result=fetch(self.p,lambda url:source)
  self.assertEqual(result['date'],'2026-09-17');self.assertEqual(w.select([result],CLOCK)[0],[])
  source['resultList']['result'][0]['doi']='10.1234/wrong'
  with self.assertRaises(w.Halt):fetch(self.p,lambda url:source)
 def test_runtime_truncated_fingerprint_is_matched_and_revalidated(self):
  value={'tr':dict(tr(),validationVersion=2,sourceFingerprint=self.p['sourceHash'][:16],model='existing')}
  self.assertIsNotNone(w.runtime_value('translate',value,self.p))
  value['tr']['sourceFingerprint']='0'*16
  self.assertIsNone(w.runtime_value('translate',value,self.p))
 def test_public_ui_contract_has_both_identity_aliases_and_safe_meta(self):
  from build_public import public_weekly_board,pregenerated_map
  cache={'entries':{}};w.store(cache,self.p,'translate',tr(),'existing','2026-10-07','fixture')
  data=w.board([self.p],w.select([paper()],CLOCK)[1],cache,{'secret':'excluded'})
  data['items'][0]['privatePath']='secret'
  public=public_weekly_board(data);mapping=pregenerated_map(public)
  self.assertEqual(mapping['pmid:1'],mapping['doi:10.1234/1'])
  self.assertEqual(mapping['pmid:1']['translation'],tr());self.assertNotIn('secret',json.dumps(mapping))
  self.assertFalse(mapping['pmid:1']['meta']['allowAutomaticGeneration'])
 def test_board_contract_explicit_pending_and_no_auto_generation(self):
  board=w.board([self.p],w.select([paper()],CLOCK)[1],{'entries':{}},{'mode':'offline'})
  row=board['items'][0];self.assertFalse(row['allowAutomaticGeneration']);self.assertEqual(row['missingTasks'],list(w.TASKS));self.assertEqual(row['precomputeStatus'],'pending');self.assertIn('未阅读全文',board['caveat'])

if __name__=='__main__':unittest.main()
