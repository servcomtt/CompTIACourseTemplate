#!/usr/bin/env python3
"""Import of a provided question set (pdftotext -layout text) into content/study-spa/quiz_data_full.js. COURSE-OWNED: the domain list and classify() keywords below are per course; the template sync never overwrites this file.
Usage: python3 scripts/import-private-qa.py qa.txt   (qa.txt = pdftotext -layout output)
The output file is PUBLIC BY DECISION and tracked; everything else under content/private/ stays private. It is sanitised below (no notes, paths or held reasons). Interactive/PBQ items and exhibit items without a transcription are held back; transcribed exhibits are attached as the `exhibit` field."""
import re,json,sys,os,html
from collections import Counter
src=sys.argv[1]
root=os.path.abspath(os.path.join(os.path.dirname(__file__),'..'))
t=open(src,encoding='utf-8').read().replace('\f','\n')
parts=re.split(r'^QUESTION (\d+)\s*$',t,flags=re.M)
DOM=['Governance, Risk, and Compliance','Security Architecture','Security Engineering','Security Operations']
KW=[
 r'governance|compliance|\bGRC\b|policy|policies|risk (assessment|register|appetite|tolerance|management)|third-party|vendor|GDPR|CCPA|HIPAA|PCI|ISO|SOC 2|NIST|COBIT|ITIL|audit|threat model|STRIDE|ATT&CK|kill chain|diamond|\bAI\b|prompt injection|LLM|generative|legal hold|e-discovery|data sovereignty|privacy|RACI|BIA|continuity|business impact',
 r'architecture|design|zero trust|segmentation|SASE|SD-WAN|CASB|cloud|federat|SSO|SAML|PKI|certificate authority|\bCA\b|ABAC|RBAC|SDLC|SAST|DAST|SBoM|supply chain|CI/CD|load balanc|CDN|WAF|reverse proxy|API gateway|DLP|data classification|hybrid|container|serverless|shared responsibility|resilien|availability|redundan',
 r'crypto|encrypt|TLS|cipher|hash|HSM|TPM|secure boot|firmware|EDR|endpoint|SELinux|hardening|MDM|IAM|OAuth|Kerberos|MFA|PAM|DNS|DKIM|SPF|DMARC|IPS|IDS|VPN|SCADA|ICS|\bOT\b|IoT|embedded|legacy|PowerShell|Python|Bash|Terraform|Ansible|SOAR|playbook|YAML|script|IaC|SCAP|CVSS|automation|quantum|forward secrecy|homomorphic|signature|tokeniz|key management',
 r'SIEM|log|alert|monitor|threat hunt|intelligence|STIX|TAXII|YARA|Sigma|Snort|honeypot|OSINT|incident|forensic|malware|reverse engineer|sandbox|IoC|indicator|root cause|timeline|vulnerabilit|injection|XSS|CSRF|SSRF|overflow|race condition|TOCTOU|deserializ|exploit|patch|attack surface|mitigat|\bUBA\b|baseline|triage|containment|memory dump|packet capture|volatile',
]
# Phase E outputs (all optional, private): content/private/domain-overrides.json = {"<num or qa number>": "<domain>"};
# content/private/hold.json = {"<num>": "<reason>"} questions held back as unverified/disputed.
def _load_priv(name):
    f=os.path.join(root,'content','private',name)
    return json.load(open(f,encoding='utf-8')) if os.path.exists(f) else {}
DOM_OVR={int(k)%1000:v for k,v in _load_priv('domain-overrides.json').items() if not str(k).startswith('_')}
HOLD={int(k)%1000:v for k,v in _load_priv('hold.json').items() if not str(k).startswith('_')}
def _hold_reason(n): return HOLD[n] if HOLD[n].startswith('retired:') else 'unverified: '+HOLD[n]
for _v in DOM_OVR.values(): assert _v in DOM,'bad domain override: '+_v
def classify(txt):
    sc=[len(re.findall(k,txt,re.I)) for k in KW]
    # weights favour later (engineering/ops) slightly when tied
    best=max(range(4),key=lambda i:(sc[i],i in (2,3)))
    return DOM[best]
# Transcribed exhibits (Phase C): content/private/exhibits/part-N.json -> {question number: exhibit text}
EX={}
_exdir=os.path.join(root,'content','private','exhibits')
if os.path.isdir(_exdir):
    _items=[]
    for _f in sorted(os.listdir(_exdir)):
        if re.match(r'part-\d+\.json$',_f):
            _items+=json.load(open(os.path.join(_exdir,_f),encoding='utf-8'))
    _by={}
    for _e in sorted(_items,key=lambda e:(e['page'],e['imageIndex'])):
        _by.setdefault(int(_e['question']),[]).append(_e['exhibit'])
    for _q,_t in _by.items():
        EX[_q]=_t[0] if len(_t)==1 else '\n\n'.join('[Exhibit %d of %d]\n%s'%(i+1,len(_t),x) for i,x in enumerate(_t))
    json.dump({str(k):v for k,v in EX.items()},open(os.path.join(_exdir,'by-question.json'),'w',encoding='utf-8'),indent=1,ensure_ascii=False)
qs=[];held=[]
for i in range(1,len(parts),2):
    n=int(parts[i]);body=parts[i+1]
    m=re.search(r'^Correct Answer:\s*([A-H ,]+)\s*$',body,re.M)
    if not m: held.append((n,'no-answer/PBQ'));continue
    pre=body[:m.start()];post=body[m.end():]
    ans=re.sub(r'[^A-H]','',m.group(1))
    om=list(re.finditer(r'^([A-H])\.\s+(.*)$',pre,re.M))
    letters=[o.group(1) for o in om]
    if len(om)<2 or letters!=list('ABCDEFGH'[:len(om)]): held.append((n,'options'));continue
    stem=pre[:om[0].start()].strip()
    opts=[re.sub(r'\s+',' ',o.group(2)+pre[o.end():(om[k+1].start() if k+1<len(om) else len(pre))]).strip() for k,o in enumerate(om)]
    if any(not o for o in opts) or any(c not in letters for c in ans): held.append((n,'options'));continue
    if re.search(r'\bdrag\b|hotspot|click on',stem,re.I):
        held.append((n,'interactive'));continue
    # Image-bearing questions all have a transcription in EX; stems with no image carry their log/code as text.
    exp=re.sub(r'^\s*Explanation\s*(Explanation/Reference:)?\s*','',post.strip(),flags=re.S); exp=re.sub(r'^Explanation/Reference:\s*','',exp); exp=re.sub(r'\s+',' ',exp).strip()
    stem=re.sub(r'[ \t]+',' ',stem); stem=re.sub(r'\n(?!\n)',' ',stem); stem=re.sub(r'\n{2,}','\n',stem).strip()
    if n in HOLD:
        held.append((n,_hold_reason(n)));continue
    qs.append((n,stem,opts,ans,exp,EX.get(n)))
bank=[];expl={}
for n,stem,opts,ans,exp,exh in qs:
    num=1000+n; L='ABCDEFGH'[:len(opts)]; topic=DOM_OVR.get(n) or classify(stem+' '+' '.join(opts)+' '+exp)
    bank.append({'num':num,'q':stem,'opts':[[L[k],o] for k,o in enumerate(opts)],'ans':ans,'topic':topic})
    if exh: bank[-1]['exhibit']=exh
    e=html.escape
    expl[str(num)]={'correct':' '.join('<strong>%s)</strong> <strong>%s</strong> is correct.'%(c,e(opts[L.index(c)])) for c in ans)+' <br>'+e(exp),
                    'wrong':'<br>'.join('<strong>%s)</strong> <em>%s</em> — not the best answer for this scenario.'%(c,e(opts[k])) for k,c in enumerate(L) if c not in ans),
                    'domain':topic}
# Interactive (PBQ) conversions: content/private/interactive/*.json (Phase D). Each item:
# {question: <qa number>, type: dropdown|match|order|hotspot|sim, q: stem, topic?: domain, exhibit?: text, explanation: text, ...type fields (see index.html engine)}
_idir=os.path.join(root,'content','private','interactive')
n_inter=0
if os.path.isdir(_idir):
    for _f in sorted(os.listdir(_idir)):
        if not re.match(r'part-.*\.json$',_f): continue
        for it in json.load(open(os.path.join(_idir,_f),encoding='utf-8')):
            n=int(it['question']); num=1000+n
            if n in HOLD:
                held=[h for h in held if h[0]!=n]+[(n,_hold_reason(n))]; continue
            topic=DOM_OVR.get(n) or it.get('topic') or classify(it['q']+' '+it.get('explanation',''))
            e=html.escape
            entry={k:v for k,v in it.items() if k not in ('question','explanation','topic')}
            entry.update({'num':num,'topic':topic,
                # plain-text fallback so the question still works if the interactive engine is unavailable
                'opts':[['A','I worked through this scenario and will check the explanation for the answer key.']],'ans':'A'})
            bank.append(entry)
            expl[str(num)]={'correct':'<strong>Answer key:</strong> '+e(it.get('explanation','')).replace('\n','<br>'),'wrong':'','domain':topic}
            held=[h for h in held if h[0]!=n]; n_inter+=1
    if n_inter: print('interactive questions loaded:',n_inter)
# Verification fixes (Stage 7A): content/private/fixes/*.json, applied LAST, keyed by "<num>" (n = num-1000).
#  stems.json {num: stem}; keys.json {num: new key letters}; explanations.json {num: {correct, wrong:{letter:text}}};
#  best-answer.json {num: note} (appended to the correct explanation). Retirements live in hold.json ('retired:' reasons).
_fx=lambda name:{int(k)%1000:v for k,v in _load_priv(os.path.join('fixes',name)).items() if not str(k).startswith('_')}
FX_STEM,FX_KEY,FX_EXP,FX_BEST=_fx('stems.json'),_fx('keys.json'),_fx('explanations.json'),_fx('best-answer.json')
_byn={b['num']-1000:b for b in bank}
_fixed=Counter()
# Text overrides (option-fixes.json): list of {num, field: 'options'|'exhibit'|'stem', index?, old, new, reason}.
#  options: `index` is a letter ('A') or 0-based int; exhibit/stem have no index. `old` must occur EXACTLY ONCE in the current text
#  (it may be the whole text), otherwise the import fails loudly so a fix can never silently misapply. A fix on a held or
#  missing question also fails. Explanations that quote a changed option are rewritten to the new wording after all fixes.
_ofx=_load_priv(os.path.join('fixes','option-fixes.json')) or []
_optchg={}
for _f in _ofx:
    _n=int(_f['num'])%1000; _b=_byn.get(_n); _fld=_f['field']
    assert _b is not None,'option-fix %s: question not in bank (held or missing)'%_f['num']
    assert _fld in ('options','exhibit','stem'),'option-fix %s: bad field %s'%(_f['num'],_fld)
    assert _f.get('old') and 'new' in _f and _f['old']!=_f['new'],'option-fix %s: needs distinct old/new'%_f['num']
    if _fld=='options':
        _i=_f['index']; _i='ABCDEFGH'.index(_i) if isinstance(_i,str) else int(_i)
        assert 0<=_i<len(_b['opts']),'option-fix %s: bad index'%_f['num']
        _cur=_b['opts'][_i][1]
    else: _cur=_b.get('exhibit' if _fld=='exhibit' else 'q','')
    assert _cur.count(_f['old'])==1,'option-fix %s %s: old text must match exactly once (found %d): %r'%(_f['num'],_fld,_cur.count(_f['old']),_f['old'])
    _nw=_cur.replace(_f['old'],_f['new'])
    if _fld=='options':
        _optchg.setdefault(_n,[]).append((_cur,_nw)); _b['opts'][_i][1]=_nw
    elif _fld=='exhibit': _b['exhibit']=_nw
    else: _b['q']=_nw
    _fixed['option-fix:'+_fld]+=1
for n,v in FX_KEY.items():
    b=_byn.get(n)
    if b and 'opts' in b and len(b['opts'])>1: b['ans']=v; _fixed['key']+=1
for n,v in FX_STEM.items():
    if n in _byn: _byn[n]['q']=v; _fixed['stem']+=1
for n,fx in FX_EXP.items():
    b=_byn.get(n)
    if not b or len(b['opts'])<2: continue
    L=[o[0] for o in b['opts']]; O={o[0]:o[1] for o in b['opts']}; ans=b['ans']; e=html.escape; old=expl[str(b['num'])]
    txt=html.unescape(fx['correct']).strip()
    m=re.match(r'^([A-H](?:\s*(?:,|and|&)?\s*[A-H])*)\)\s*(.*)$',txt,re.S)
    if m and re.sub(r'[^A-H]','',m.group(1))==ans: cor='<strong>%s)</strong> %s'%(m.group(1),e(m.group(2)))
    else: cor=' '.join('<strong>%s)</strong> <strong>%s</strong> is correct.'%(c,e(O[c])) for c in ans)+' <br>'+e(txt)
    oldw={}
    for part in old['wrong'].split('<br>'):
        mm=re.match(r'<strong>([A-H])\)</strong>',part)
        if mm: oldw[mm.group(1)]=part
    wr=[]
    for c in L:
        if c in ans: continue
        if c in fx['wrong']: wr.append('<strong>%s)</strong> <em>%s</em> — %s'%(c,e(O[c]),e(html.unescape(fx['wrong'][c]).strip())))
        elif c in oldw: wr.append(oldw[c])
    old['correct']=cor; old['wrong']='<br>'.join(wr); _fixed['explanation']+=1
for n,note in FX_BEST.items():
    b=_byn.get(n)
    if b: expl[str(b['num'])]['correct']+=' Best answer: '+html.escape(html.unescape(note).strip()); _fixed['best-answer']+=1
# Keep explanations in step with changed option text (they quote options in <strong>/<em>).
for _n,_ch in _optchg.items():
    _x=expl[str(_byn[_n]['num'])]
    for _o,_nw in _ch:
        for _k in ('correct','wrong'): _x[_k]=_x[_k].replace(html.escape(_o),html.escape(_nw))
if _fixed: print('fixes applied:',dict(_fixed))
# Public-safe sanitising: drop reviewer/adaptation notes and fail on anything pointing into private folders.
PRIV_KEYS=('adaptNote','note','notes','reviewer','verifier','source','page','image','file','heldReason')
def _scrub(o):
    if isinstance(o,dict): return {k:_scrub(v) for k,v in o.items() if k not in PRIV_KEYS}
    if isinstance(o,list): return [_scrub(v) for v in o]
    return o
bank=[_scrub(b) for b in bank]
FORBID=re.compile(r'content/private|content\\private|qa\.txt|adaptNote|unverified:|retired:|exhibits/pages|held-back|hold\.json|materials/|\.pdf\b',re.I)
_json=json.dumps(bank,ensure_ascii=False)+json.dumps(expl,ensure_ascii=False)
_bad=sorted(set(m.group(0) for m in FORBID.finditer(_json)))
assert not _bad,'private strings in public bank: %s'%_bad
assert not [b for b in bank if b['num']-1000 in HOLD],'held question leaked'
out='// Full question bank (public by decision). Generated by scripts/import-private-qa.py; appends to QUIZ_BANK/EXPLANATIONS.\n(function(){\nvar Q=%s;\nvar E=%s;\nif(typeof QUIZ_BANK!=="undefined"){Q.forEach(function(q){QUIZ_BANK.push(q);});}\nif(typeof EXPLANATIONS!=="undefined"){Object.keys(E).forEach(function(k){EXPLANATIONS[k]=E[k];});}\n})();\n'%(json.dumps(bank,ensure_ascii=False),json.dumps(expl,ensure_ascii=False))
open(os.path.join(root,'content','study-spa','quiz_data_full.js'),'w',encoding='utf-8').write(out)
os.makedirs(os.path.join(root,'content','private'),exist_ok=True)
json.dump({'held':held},open(os.path.join(root,'content','private','held-back.json'),'w'),indent=1)
from collections import Counter
print('imported',len(bank),'held',len(held),dict(Counter(h[1] for h in held)),dict(Counter(b['topic'] for b in bank)))
print('by type:',dict(Counter(b.get('type','mcq') for b in bank)))
print('wrote content/study-spa/quiz_data_full.js')
