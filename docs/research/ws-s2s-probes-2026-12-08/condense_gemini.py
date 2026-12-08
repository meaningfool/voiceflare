import json,sys,re
def b64n(s): return int(s.split()[1]) if isinstance(s,str) and s.startswith('<base64') else len(s or '')*3//4
def red(s): return re.sub(r'"newHandle": "[0-9a-f-]{36}"','"newHandle": "<handle>"', re.sub(r'"handle": "[0-9a-f-]{36}"','"handle": "<handle>"', s))
def condense(path, start=0, end=10**9, maxlen=230, brief=False):
  d=json.load(open(path)); out=[]; run=None; empties=0
  def flush():
    nonlocal run, empties
    if run: out.append(f"{run['t0']:>6}  in   [{run['n']} serverContent.modelTurn audio frames, {run['bytes']/48000:.2f}s of 24 kHz PCM, until t={run['t1']}]" + (f" outputTranscription: {json.dumps(run['text'],ensure_ascii=False)}" if run['text'] else ''))
    if empties: out.append(f"{'':>6}  in   [{empties} empty {{}} frames interleaved]")
    run=None; empties=0
  for e in d['trace']:
    t=e['t']; m=e['msg']
    if t<start or t>end: continue
    if e['dir']=='out' and isinstance(m,dict) and 'audio' in (m.get('realtimeInput') or {}) and 'sample' not in e: continue
    if e['dir']=='in' and m=={}: empties+=1; continue
    sc=m.get('serverContent') if isinstance(m,dict) else None
    if sc and 'modelTurn' in sc and set(sc)<={'modelTurn','outputTranscription'}:
      if run is None: run={'t0':t,'n':0,'bytes':0,'text':''}
      run['n']+=1; run['t1']=t; run['bytes']+=sum(b64n(p.get('inlineData',{}).get('data')) for p in sc['modelTurn']['parts']); run['text']+=sc.get('outputTranscription',{}).get('text','')
      continue
    if sc and set(sc)=={'outputTranscription'} and run: run['text']+=sc['outputTranscription']['text']; continue
    flush()
    if e['dir']=='note': out.append(f"{t:>6}  //   {m}"); continue
    if brief and isinstance(m,dict) and 'setup' in m:
      st=json.loads(json.dumps(m['setup']))
      if 'systemInstruction' in st: st['systemInstruction']='<interviewer prompt, as in the first trace>'
      if st.get('tools'):
        b=st['tools'][0]['functionDeclarations'][0].get('behavior')
        st['tools']=f'<finish declaration as in the first trace{", behavior: "+b if b else ", no behavior"}>'
      m={'setup':st}
    if isinstance(m,dict) and 'usageMetadata' in m:
      um=m['usageMetadata']; m=dict(m); m['usageMetadata']={k:um[k] for k in um if k in('promptTokenCount','responseTokenCount','thoughtsTokenCount','totalTokenCount')} | {'…':'details omitted'}
    s=red(json.dumps(m,ensure_ascii=False))
    if 'sample' in e: s+='   // '+e['sample']
    out.append(f"{t:>6}  {e['dir']:<4} {s if len(s)<=maxlen or e['dir']=='out' else s[:maxlen]+'…'}")
  flush(); return '\n'.join(out)
if __name__=='__main__': print(condense(sys.argv[1]))
