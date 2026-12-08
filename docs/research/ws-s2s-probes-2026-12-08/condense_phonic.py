import json,re
def pcondense(path, start=0, end=10**9, brief=False, maxlen=260, quiet=False):
  d=json.load(open(path)); out=[]; run=None; txt=''
  def flush():
    nonlocal run, txt
    if run and txt: out.append(f"{run[0]:>6}  in   [{run[1]} audio_chunk frames, {run[2]/48000:.2f}s of 24 kHz PCM, until t={run[3]}]" + (f" text: {json.dumps(txt,ensure_ascii=False)}" if txt else ' (silence, text "")'))
    run=None; txt=''
  for e in d['trace']:
    t=e['t']; m=e['msg']
    if t<start or t>end: continue
    if e['dir']=='out' and isinstance(m,dict) and m.get('type')=='audio_chunk' and 'sample' not in e: continue
    if isinstance(m,dict) and m.get('type')=='audio_chunk' and e['dir']=='in':
      a=m.get('audio',''); n=int(a.split()[1]) if a.startswith('<base64') else len(a)*3//4
      if run and bool(txt or m.get('text'))!=bool(txt) and not txt: flush()
      if run is None: run=[t,0,0,t]
      run[1]+=1; run[2]+=n; run[3]=t; txt+=m.get('text','')
      continue
    flush()
    if e['dir']=='note' and quiet and (': ended by' in m or 'timeout waiting' in m): continue
    if e['dir']=='note': out.append(f"{t:>6}  //   {m}"); continue
    if brief and isinstance(m,dict) and m.get('type')=='config': m={**m,'system_prompt':'<interviewer prompt, as in the first trace>','tools':'<finish tool, as in the first trace>' if m.get('tools') else []}
    if isinstance(m,dict) and m.get('type')=='reset': m={**m,'config':'<the same config as at the start, without "type">'}
    if isinstance(m,dict) and m.get('type')=='update_tools_subset' and m.get('tools'): m={**m,'tools':['<finish tool, as in config>']}
    s=json.dumps(m,ensure_ascii=False)
    s=re.sub(r'conv_[0-9a-f-]{36}','conv_<id>',s)
    if 'sample' in e: s+='   // '+e['sample']
    out.append(f"{t:>6}  {e['dir']:<4} {s if len(s)<=maxlen or e['dir']=='out' else s[:maxlen]+'…'}")
  flush(); return '\n'.join(out)
