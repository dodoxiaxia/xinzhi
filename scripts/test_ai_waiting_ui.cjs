'use strict';
// Actual application helpers with fake clocks and zero real requests/models.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict');
const src=fs.readFileSync(path.join(__dirname,'../app.js'),'utf8');
const fn=n=>{const m=src.match(new RegExp('  function '+n+'\\([^]*?\\n  }'));if(!m)throw Error(n);return m[0];};
const cs=n=>src.match(new RegExp('  const '+n+' =[^]*?;'))[0];
const start=src.indexOf('  // ---- Public-abstract study services:'),end=src.indexOf('  // ---- End public-abstract study services.');
const code=[...['aiRequest','aiRun','aiUnconfirmed','paperTask','recordTask','rerenderReader','aiTaskStatus','aiWaitingMessage','aiReconcileBlocked','aiLookupRecord','aiGenerationBlocked','aiPostRecord','aiApiCheck','trCheck','aiTitle','aiTitleCheck','validTranslation','aiInterpret','aiErrorMessage'].map(fn),cs('AI_ERR'),cs('AI_MODEL_ERR'),src.slice(start,end),'const LIVE_TR={},LIVE_QL={}; let AI_AVAIL=true;const trKeyOf=p=>p.pmid?"pmid:"+p.pmid:"doi:"+p.doi;Object.assign(globalThis,{STUDY_RESULTS,COMPARE_RESULTS,LIVE_TR,LIVE_QL});globalThis.setAiAvail=v=>{AI_AVAIL=v;};'].join('\n');
let calls=[],ticks=new Map(),seq=0,reply,renders=0;
const a={id:'a',pmid:'1001',doi:'10.1000/a',title:'Public title',summary:'Never send browser summary'},b={id:'b',pmid:'1002',doi:'10.1000/b',title:'Second'};
const state={huddle:['a','b'],huddleCompare:['a','b'],activeDrawerPaper:a};
const c=vm.createContext({DEFERRED:false,partsReady:()=>true,PART_STATE:{},forgetPaper:()=>{},AbortController,URL,Date,console,state,allPapersMap:new Map([['a',a],['b',b]]),huddlePaper:id=>({a,b})[id]||null,$:()=>({}),showToast:()=>{},openReaderDrawer:()=>renders++,openHuddleModal:()=>renders++,esc:x=>String(x),preGeneratedOf:()=>null,qlKey:p=>p.doi,contentDate:x=>x,safeSourceUrl:()=>'',journalMetricBadge:()=>'',journalMetricDetails:()=>'',journalMetricText:()=>'',hasAbstract:p=>!!(p&&(p.summary||(p.abstractSections||[]).some(s=>s&&s.text)||(p.quicklook&&p.quicklook.abstract))),setTimeout:(f,ms)=>{const id=++seq;ticks.set(id,{f,ms});return id;},clearTimeout:id=>ticks.delete(id),fetch:(url,options)=>{calls.push({url,options});return reply(url,options);}});vm.runInContext(code,c);
const flush=()=>new Promise(r=>setImmediate(r));const json=j=>Promise.resolve({json:async()=>j});
const fire=ms=>{const t=[...ticks.values()].find(t=>t.ms===ms);assert(t,'timer '+ms);t.f();};
const reset=()=>{calls=[];ticks.clear();for(const cache of [c.STUDY_RESULTS,c.COMPARE_RESULTS,c.LIVE_TR,c.LIVE_QL])for(const k of Object.keys(cache))delete cache[k];for(const p of [a,b])for(const k of Object.keys(p))if(k.startsWith('_'))delete p[k];state.activeDrawerPaper=a;state.huddleCompare=['a','b'];};
const unknown=()=>new Promise(()=>{});let count=0;const test=async(name,f)=>{reset();await f();count++;console.log('PASS '+name);};
(async()=>{
 await test('GET stalled body is bounded at 15 seconds',async()=>{reply=()=>Promise.resolve({json:unknown});c.studyCheck(a);await flush();fire(15000);await flush();assert.equal(c.STUDY_RESULTS['pmid:1001'].state,'error');assert.equal(c.STUDY_RESULTS['pmid:1001'].canGenerate,false);assert(c.studyBoxHtml(a).includes('重查已有结果'));assert.equal(ticks.size,0);});
 await test('POST stalled body reaches waiting; duplicate clicks stay unpaid',async()=>{c.STUDY_RESULTS['pmid:1001']={state:'ready',canGenerate:true};reply=()=>Promise.resolve({json:unknown});c.aiStudy(a);fire(45000);assert(c.studyBoxHtml(a).includes('用时较长'));await flush();fire(170000);await flush();assert.equal(c.STUDY_RESULTS['pmid:1001'].state,'waiting');assert(c.studyBoxHtml(a).includes('读取已有研究结构'));c.aiStudy(a);assert.equal(calls.length,1);assert(!calls[0].options.body.includes(a.summary));});
 await test('409 waiting yields GET-only recovery and explicit failed receipt',async()=>{c.STUDY_RESULTS['pmid:1001']={state:'ready',canGenerate:true};reply=()=>json({ok:false,error:'in_progress',taskStatus:'waiting',retryAfterSeconds:3});c.aiStudy(a);await flush();assert(c.studyBoxHtml(a).includes('3 秒'));reply=()=>json({ok:true,found:false,canGenerate:true,taskStatus:'failed',task:{status:'failed',error:'task_timeout'}});c.studyCheck(a,true);await flush();assert.equal(c.STUDY_RESULTS['pmid:1001'].state,'error');assert(c.studyBoxHtml(a).includes('时限内'));assert(c.studyBoxHtml(a).includes('重试生成'));assert.equal(calls.filter(r=>r.options.method==='POST').length,1);});
 await test('unknown old GET response cannot release a waiting task',async()=>{c.STUDY_RESULTS['pmid:1001']={state:'waiting',canGenerate:false};reply=()=>json({ok:true,found:false,canGenerate:true});c.studyCheck(a,true);await flush();assert.equal(c.STUDY_RESULTS['pmid:1001'].state,'waiting');c.aiStudy(a);assert.equal(calls.length,1);});
 await test('GET idle allows only a new explicit paid click',async()=>{c.STUDY_RESULTS['pmid:1001']={state:'waiting',canGenerate:false};reply=()=>json({ok:true,found:false,canGenerate:true,taskStatus:'idle'});c.studyCheck(a,true);await flush();assert.equal(c.STUDY_RESULTS['pmid:1001'].state,'ready');assert(!calls.some(r=>r.options.method==='POST'));});
 await test('late response cannot replace a newer source-bound record',async()=>{let resolve;reply=()=>new Promise(r=>resolve=r);c.studyCheck(a);const newer={state:'waiting',msg:'newer',canGenerate:false};c.STUDY_RESULTS['pmid:1001']=newer;resolve({json:async()=>({ok:true,found:false,canGenerate:true})});await flush();assert.equal(c.STUDY_RESULTS['pmid:1001'],newer);});
 await test('compare deadline and selection change retain correct group state',async()=>{const key=c.compareKey([a,b]);c.COMPARE_RESULTS[key]={state:'ready',canGenerate:true};reply=unknown;c.aiCompare();state.huddleCompare=['a'];const before=renders;fire(170000);await flush();assert.equal(c.COMPARE_RESULTS[key].state,'waiting');assert.equal(renders,before);c.aiCompare();assert.equal(calls.length,1);});
 await test('compare failure receipt reopens explicit retry without paid GET',async()=>{const key=c.compareKey([a,b]);c.COMPARE_RESULTS[key]={state:'waiting',canGenerate:false};reply=()=>json({ok:true,found:false,canGenerate:true,taskStatus:'failed',task:{status:'failed',error:'metadata_timeout'}});c.compareCheck(true);await flush();assert.equal(c.COMPARE_RESULTS[key].state,'error');assert(c.compareBoxHtml([a,b]).includes('公开摘要读取超时'));assert.equal(calls[0].options.method,undefined);});
 await test('quicklook interruption waits; read-only idle recovery',async()=>{a._aiState='none';reply=()=>Promise.reject(Error('secret upstream'));c.aiInterpret(a);await flush();assert.equal(a._aiState,'waiting');c.aiInterpret(a);assert.equal(calls.length,1);reply=()=>json({ok:true,found:false,canGenerate:true,taskStatus:'idle'});c.aiApiCheck(a,true);await flush();assert.equal(a._aiState,'none');assert.equal(calls.length,2);assert.equal(calls[1].options.method,undefined);});
 await test('cached translation is loaded once with GET',async()=>{
   reply=()=>json({ok:true,found:true,tr:{abstract_zh:'已有译文',title_zh:'已有标题'}});
   c.trCheck(a);
   c.trCheck(a);
   await flush();
   assert.equal(c.LIVE_TR['pmid:1001'].abstract_zh,'已有译文');
   assert.equal(a.titleZh,'已有标题');
   assert.equal(calls.length,1);
   assert.equal(calls[0].url,'/api/ai?task=translate&k=pmid%3A1001');
   assert.equal(calls[0].options.method,undefined);
   delete a.titleZh;
 });
 await test('translation lookup timeout does not retry or generate',async()=>{
   reply=unknown;
   c.trCheck(a);
   fire(15000);
   await flush();
   c.trCheck(a);
   assert.equal(calls.length,1);
   assert.equal(calls[0].options.method,undefined);
   assert.equal(c.LIVE_TR['pmid:1001'],undefined);
 });
 await test('title interruption is recovered with title GET only',async()=>{reply=unknown;c.aiTitle(a);fire(170000);await flush();assert.equal(a._ttState,'waiting');c.aiTitle(a);assert.equal(calls.length,1);reply=()=>json({ok:true,found:true,tt:{title_zh:'已有标题'},taskStatus:'completed'});c.aiTitleCheck(a);await flush();assert.equal(a.titleZh,'已有标题');assert(calls[1].url.includes('task=title'));assert.equal(calls[1].options.method,undefined);});
 await test('no public abstract hides study generate CTA and does not claim to read the abstract',async()=>{const cpaper={id:'c',pmid:'1003',doi:'10.1000/c',title:'No abstract'};c.STUDY_RESULTS['pmid:1003']={state:'ready',canGenerate:true};const html=c.studyBoxHtml(cpaper);assert(html.includes('暂无公开摘要'),html);assert(!html.includes('点击后由模型读取公开摘要'),html);assert(!html.includes('data-action="ai-study"'),html);assert(!html.includes('提取研究结构与核对清单'),html);});
 await test('abstract still being fetched shows loading, then the empty notice only after the fetch ends',async()=>{const cpaper={id:'c2',pmid:'1004',doi:'10.1000/c2',title:'Fetching',_absState:'loading'};c.STUDY_RESULTS['pmid:1004']={state:'ready',canGenerate:true};let html=c.studyBoxHtml(cpaper);assert(html.includes('正在获取摘要…'),html);assert(!html.includes('暂无公开摘要'),html);assert(!html.includes('data-action="ai-study"'),html);cpaper._absState='none';html=c.studyBoxHtml(cpaper);assert(html.includes('暂无公开摘要，无法提取研究结构'),html);assert(!html.includes('正在获取摘要…'),html);cpaper._absState='error';html=c.studyBoxHtml(cpaper);assert(html.includes('暂无公开摘要，无法提取研究结构'),html);cpaper._absState='loading';cpaper.abstractSections=[{label:'',text:'Arrived'}];html=c.studyBoxHtml(cpaper);assert(!html.includes('正在获取摘要…'),html);assert(html.includes('提取研究结构与核对清单'),html);});
 await test('paper with abstract still offers extract when canGenerate',async()=>{c.STUDY_RESULTS['pmid:1001']={state:'ready',canGenerate:true};const html=c.studyBoxHtml(a);assert(html.includes('提取研究结构与核对清单'),html);assert(html.includes('读取公开摘要'),html);});
 await test('GET timeout cannot discard waiting receipt; raw secrets never shown',async()=>{a._aiState='waiting';reply=()=>Promise.resolve({json:unknown});c.aiApiCheck(a,true);await flush();fire(15000);await flush();assert.equal(a._aiState,'waiting');assert(a._aiMsg.includes('没有重新调用模型'));assert(!c.aiErrorMessage({error:'model_failed',detail:'secret token private.example'},'study').includes('secret'));});
 await test('auth and budget denials disable retry/generate while preserving cached results',async()=>{
  const blocked=[
   ['login_required','生成需要实名登录；已有缓存仍可正常阅读。'],
   ['access_denied','当前账号暂无 AI 生成权限；已有缓存仍可正常阅读。'],
   ['budget_exhausted','今日或本月 AI 预算已用完；已保存结果仍可正常阅读。'],
   ['budget_unavailable','暂无法确认 AI 预算状态，已暂停生成；已保存结果仍可正常阅读。'],
   ['budget_settlement_unknown','预算结算状态尚未确认，为避免重复计费已暂停生成；请勿重试，可读取已有结果确认。'],
   ['budget_reconcile_pending','本次生成的计费结果待核对，暂不能重新生成；已有缓存仍可正常阅读。'],
   ['daily_cap','今日 AI 额度已用完，明天再试。'],
   ['provider_budget','今天的模型调用次数已达上限；已保存结果仍可阅读。'],
   ['generation_off','AI 功能暂未开放。'],
   ['not_configured','AI 服务尚未配置完成，需要维护者处理。']
  ];
  for(const [err,msg] of blocked){
   c.setAiAvail(true);
   a._aiState='none';a._aiMsg='';
   reply=()=>json({ok:false,error:err});
   c.aiInterpret(a);await flush();
   assert.equal(a._aiState,'off',err+' disables quicklook');
   assert.equal(a._aiMsg,msg,err+' quicklook message');
   const before=calls.length;c.aiInterpret(a);assert.equal(calls.length,before,err+' quicklook stops reposting');

   c.setAiAvail(true);
   a._ttState='';a._ttMsg='';
   c.aiTitle(a);await flush();
   assert.equal(a._ttState,'off',err+' disables title');
   assert.equal(a._ttMsg,msg,err+' title message');
   const beforeTitle=calls.length;c.aiTitle(a);assert.equal(calls.length,beforeTitle,err+' title stops reposting');

   c.setAiAvail(true);
   c.STUDY_RESULTS['pmid:1001']={state:'ready',canGenerate:true};
   c.aiStudy(a);await flush();
   assert.equal(c.STUDY_RESULTS['pmid:1001'].state,'error');
   assert.equal(c.STUDY_RESULTS['pmid:1001'].canGenerate,false,err+' sets canGenerate:false for study');
   assert.equal(c.STUDY_RESULTS['pmid:1001'].msg,msg);
   const studyHtml=c.studyBoxHtml(a);
   assert(studyHtml.includes(msg)&&!studyHtml.includes('data-action="ai-study"')&&!studyHtml.includes('重试生成'),err+' hides study retry');
   if(err==='budget_settlement_unknown')assert(!/<button[^>]*>[^<]*(?:重试|生成)/.test(studyHtml)&&studyHtml.includes('data-action="study-check"'));
  }
  c.setAiAvail(true);
  const mb=c.aiPostRecord({ok:false,error:'model_failed',detail:'provider_budget'},'study',null);
  assert.equal(mb.canGenerate,false);
  const settleMb=c.aiPostRecord({ok:false,error:'model_failed',detail:'budget_settlement_unknown'},'study',null);
  assert.equal(settleMb.canGenerate,false);
  const transient=c.aiPostRecord({ok:false,error:'task_timeout'},'study',null);
  assert.equal(transient.canGenerate,true);
  c.setAiAvail(false);
  reply=()=>json({ok:true,found:false,canGenerate:true,taskStatus:'idle'});
  c.aiApiCheck(a,true);await flush();
  assert.equal(a._aiState,'off','AI_AVAIL=false suppresses generate even when server config canGenerate=true');
  c.studyCheck(a,true);await flush();
  assert.equal(c.STUDY_RESULTS['pmid:1001'].canGenerate,false,'AI_AVAIL=false keeps study canGenerate=false');
  c.setAiAvail(true);
  c.LIVE_QL['10.1000/a']={one_line:'cached'};
  assert.equal(c.LIVE_QL['10.1000/a'].one_line,'cached');
 });
 console.log(count+' actual-app AI waiting/deadline scenarios passed; zero live models or network.');
})().catch(e=>{console.error(e);process.exitCode=1;});
