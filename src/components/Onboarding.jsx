import React, { useEffect, useMemo, useState } from 'react'
import BeetMascot from './BeetMascot.jsx'
import Ic from './Icons.jsx'
import { TourButton } from './Tour.jsx'
import { adHook } from '../lib/attribution.js'
import './tour.css'
import { MacroRing, MacroChips } from './Nutri.jsx'
import { macros, bmr, tdee, bmi, MIN_AGE, minTargetKg, targetNote, maxRate, eta, realRate } from '../lib/calories.js'
import { track } from '../lib/track.js'

import { DEFAULT_INTAKE, PREVPAT, MOTIVEPAT, mkProg, paceInfo, planWhy, activityFrom, exPool, stepsTarget } from '../lib/program.js'
import { EQLABEL } from '../data/library.js'
import { haptic, hapticSuccess } from '../lib/platform.js'
import { useCountUp } from '../lib/hooks.js'
import BodyFigure from './BodyFigure.jsx'
import { S16 } from '../lib/motion.js'
import { claimPairCode } from '../lib/sync.js'
import { SignIn } from './Account.jsx'
import { coachPeek, cleanCode, CODE_RE } from '../lib/coach.js'
import { migrate } from '../lib/store.js'
import PlanReview from './PlanReview.jsx'
import { WeekdayPick, daysLine } from './TrainSetup.jsx'
import { defaultWeekdays } from '../lib/myex.js'
import './onboarding.css'

const STEPS = ['welcome', 'goal', 'body', 'days', 'training', 'building', 'ready']
const KG_LB = 2.20462

const CLAIM_ERR = {
  bad_code: 'That code is wrong or expired.',
  too_many_tries: 'Too many tries today. Try again tomorrow.',
  sync_not_configured: 'Sync is not set up on the server yet.',
  unauthorized: 'Server key missing. Try again later.',
  offline: 'No connection.'
}

const COACH_ERR = {
  bad_code: "That code isn't recognised. Check it with your coach.",
  own_code: 'That is your own coach code.',
  coach_full: 'This coach has reached their free client limit. Ask them to upgrade, or start on your own.',
  too_many_tries: 'Too many tries today. Try again tomorrow.',
  sync_not_configured: 'Coaching is not set up on the server yet.',
  unauthorized: 'Server key missing. Try again later.',
  offline: 'No connection.'
}

export default function Onboarding({ onDone, onRestore, account }) {
  const [step, setStep] = useState(0)
  const [dir, setDir] = useState(1)
  const [name, setName] = useState('')
  const [units, setUnits] = useState('kg')
  const [p, setP] = useState({ sex: 'male', age: 28, heightCm: 178, weightKg: 82, targetKg: 76, goal: 'lose' })
  const [it, setIt] = useState({ ...DEFAULT_INTAKE, weekdays: defaultWeekdays(DEFAULT_INTAKE.daysWk) })
  const [coach, setCoach] = useState(null) // { code, name } picked on the welcome screen
  const [asCoach, setAsCoach] = useState(false) // "I coach people": Today opens coach setup after the plan is built
  const setI = (k, v) => { haptic(); setIt(s => ({ ...s, [k]: v })) }
  const setPf = (k, v) => setP(s => ({ ...s, [k]: v }))

  useEffect(() => { track('welcome') }, [])
  const id = STEPS[step]
  const go = d => { haptic(); setDir(d); setStep(s => Math.max(0, Math.min(STEPS.length - 1, s + d))); window.scrollTo(0, 0) }

  // The planned pace (kg a week) comes from the target and the timeframe, held inside the safe range. Calories are built from it.
  const profile = useMemo(() => {
    const base = { ...p, activity: activityFrom(it) }
    const want = Math.abs(p.targetKg - p.weightKg) / Math.max(1, it.timeframe * 4.33)
    return p.goal === 'maintain' ? base : { ...base, rateKg: +Math.max(0.05, Math.min(want, maxRate(base))).toFixed(2) }
  }, [p, it])
  const built = useMemo(() => mkProg(p.goal, it), [p.goal, it])
  const [swapped, setSwapped] = useState(null) // program after accepted review swaps; reset when answers change
  useEffect(() => { setSwapped(null) }, [built])
  const program = swapped || built
  const pace = paceInfo(profile, it)
  const tooLight = p.goal === 'lose' && (p.targetKg < minTargetKg(p.heightCm) || bmi(p) < 18.5)
  const valid = !tooLight && p.age >= MIN_AGE && p.age <= 100 && p.heightCm >= 120 && p.heightCm <= 230 && p.weightKg >= 35 && p.weightKg <= 250 && p.targetKg >= 35 && p.targetKg <= 250

  // Goal follows the target when the user sets one.
  useEffect(() => {
    const d = p.targetKg - p.weightKg
    if (Math.abs(d) < 0.5 && p.goal !== 'maintain') setPf('goal', 'maintain')
  }, [p.targetKg, p.weightKg]) // eslint-disable-line react-hooks/exhaustive-deps

  const finish = () => {
    hapticSuccess()
    window.scrollTo(0, 0)
    onDone({ profile, intake: it, program, settings: { name: name.trim(), units, waterTarget: 8, stepsTarget: stepsTarget(it) }, coachCode: coach?.code, asCoach })
  }

  const progress = (step / (STEPS.length - 2)) * 100

  return (
    <div className="ob">
      {id !== 'welcome' && id !== 'building' && (
        <header className="ob-top">
          <button className="ob-back" onClick={() => go(-1)} aria-label="Back">←</button>
          <div className="ob-track">
            <div className="ob-bar"><i style={{ transform: `scaleX(${Math.min(1, progress / 100)})` }} /></div>
            <span className="ob-rider" style={{ left: `${Math.min(94, Math.max(4, progress))}%` }}><BeetMascot size={30} mood={id === 'ready' ? 'cheer' : 'happy'} bubble="bottom"
              lines={{ goal: ['Pick one. You can change it.'], body: ['Numbers stay on your phone.'], days: ['No judging. Promise.'], training: ['Almost there.'], ready: ['We did it!'] }[id]} /></span>
          </div>
          <span className="label num">{Math.min(step, 5)}/5</span>
        </header>
      )}
      <div className={'ob-step ' + (dir > 0 ? 'fwd' : 'back')} key={id}>
        {id === 'welcome' && <Welcome onStart={(c, ac) => { setCoach(c || null); setAsCoach(!!ac); go(1) }} onRestore={onRestore} account={account} />}

        {id === 'goal' && (
          <Step title="What's your goal?" sub="Your program, calories and pace are built around it.">
            <div className="ob-cards stk">
              {[['lose', 'Lose fat', 'Calorie deficit, strength kept', 'trend'], ['maintain', 'Get fit & stay', 'Same weight, more muscle, more energy', 'target'], ['gain', 'Build muscle', 'Small surplus, 4 lifting days', 'train']].map(([g, t, s, ic]) => (
                <button key={g} className={'ob-card' + (p.goal === g ? ' on' : '')} onClick={() => { haptic(); setPf('goal', g); if (g === 'maintain') setPf('targetKg', p.weightKg) }}>
                  <span className={'ob-ic g-' + g}><Ic n={ic} className="solid" /></span><span><b>{t}</b><small>{s}</small></span>
                  <span className="ob-sq" />
                </button>
              ))}
            </div>
            <label>Your name<input value={name} placeholder="Optional" onChange={e => setName(e.target.value.slice(0, 24))} /></label>
            {p.goal !== 'gain' && (
              <div className="set-row">
                <div><div className="set-l">Add running?</div><div className="hint" style={{ fontSize: 12 }}>One easy run/walk day per week</div></div>
                <button className={'tgl' + (it.running ? ' on' : '')} role="switch" aria-label="Add running" aria-checked={it.running} onClick={() => setI('running', !it.running)}><i /></button>
              </div>
            )}
            <Next onClick={() => go(1)} />
          </Step>
        )}

        {id === 'body' && (
          <Step title="About you" sub="Used for your calorie target. Stays on this device.">
            <div className="grid2">
              <Field label="Units"><Seg value={units} options={[['kg', 'kg / cm'], ['lb', 'lb / ft']]} onChange={setUnits} /></Field>
              <Field label="Sex"><Seg value={p.sex} options={[['male', 'Male'], ['female', 'Female']]} onChange={v => setPf('sex', v)} /></Field>
            </div>
            <div className="grid2">
              <Field label="Age"><Stepper value={p.age} min={MIN_AGE} max={100} onChange={v => setPf('age', v)} /></Field>
              <Field label={units === 'kg' ? 'Height, cm' : 'Height, ft·in'}><Height cm={p.heightCm} units={units} onChange={v => setPf('heightCm', v)} /></Field>
            </div>
            <div className="grid2">
              <Field label={`Weight, ${units}`}><Weight kg={p.weightKg} units={units} onChange={v => setPf('weightKg', v)} /></Field>
              <Field label={`Target, ${units}`}><Weight kg={p.targetKg} units={units} onChange={v => setPf('targetKg', v)} /></Field>
            </div>
            {tooLight && <p className="hint ob-warn" role="alert">A weight-loss goal needs a target at a healthy weight (BMI 18.5 or more, about {minTargetKg(p.heightCm)} kg at your height). If you are already below it, pick Maintain or Gain muscle.</p>}
            {!tooLight && targetNote(profile) && <p className="hint">{targetNote(profile)}</p>}
            <Field label="Reach it in">
              <div className="row">
                <Stepper value={it.timeframe} min={1} max={18} suffix=" mo" onChange={v => setIt(s => ({ ...s, timeframe: v }))} />
                <div className={'ob-pace ' + pace.tone}>
                  <span className="num">{pace.line}</span>
                  {pace.hint && <small>{pace.hint}</small>}
                </div>
              </div>
              {pace.tone === 'warn' && (
                <button className="chip ob-fix" onClick={() => setI('timeframe', pace.sugg)}>Use {pace.sugg} months</button>
              )}
            </Field>
            <Field label="Work"><Chips value={it.work} options={['sedentary', 'on my feet', 'physical labor']} onChange={v => setI('work', v)} wrap /></Field>
            <Field label="Daily steps now"><Chips value={it.stepsR} options={['<5k', '5–7k', '7–10k', '10k+']} onChange={v => setI('stepsR', v)} /></Field>
            <Next onClick={() => go(1)} disabled={!valid} />
          </Step>
        )}

        {id === 'days' && (
          <Step title="Your days" sub="Honest answers make a better plan — nothing here is judged.">
            <div className="grid2">
              <Field label="Usual sleep"><Stepper value={it.sleepBase} min={4} max={11} step={0.5} suffix=" h" onChange={v => setIt(s => ({ ...s, sleepBase: v }))} /></Field>
              <Field label="Meals per day"><Stepper value={it.mealsN} min={2} max={6} onChange={v => setIt(s => ({ ...s, mealsN: v }))} /></Field>
            </div>
            <Field label="Stress"><Chips value={it.stress} options={['low', 'medium', 'high']} onChange={v => setI('stress', v)} /></Field>
            <Field label="Who cooks"><Chips value={it.cooks} options={['cook at home', 'mix', 'mostly eat out']} onChange={v => setI('cooks', v)} /></Field>
            <Field label="Sugary drinks"><Chips value={it.sugary} options={['never', 'sometimes', 'daily']} onChange={v => setI('sugary', v)} /></Field>
            <Field label="Alcohol"><Chips value={it.alcohol} options={['never', 'sometimes', 'weekly+']} onChange={v => setI('alcohol', v)} /></Field>
            <Field label="Fast food"><Chips value={it.fastfood} options={['rarely', 'weekly', 'often']} onChange={v => setI('fastfood', v)} /></Field>
            <Field label="Overeating"><Chips value={it.overeat} options={['none', 'evening–night', 'weekends']} onChange={v => setI('overeat', v)} /></Field>
            <Next onClick={() => go(1)} />
          </Step>
        )}

        {id === 'training' && (
          <Step title="Training & you" sub="This decides which exercises you get.">
            <Field label="Experience"><Chips value={it.exp} options={['beginner', 'irregular', 'regular']} onChange={v => setI('exp', v)} /></Field>
            <Field label="Where you'll train">
              <div className="ob-tiles">
                {[['home, no equipment', 'Home', 'no kit', 'home'], ['home, basic', 'Home', 'some kit', 'kettle'], ['gym', 'Gym', 'full kit', 'train']].map(([v, t, s, ic]) => (
                  <button key={v} className={'ob-tile' + (it.loc === v ? ' on' : '')} onClick={() => setI('loc', v)} aria-pressed={it.loc === v}>
                    <Ic n={ic} className="solid" /><b>{t}</b><small>{s}</small>
                  </button>
                ))}
              </div>
            </Field>
            {it.loc === 'home, basic' && (
              <Field label="Your kit">
                <div className="chips wrap">
                  {['dumbbell', 'kettlebell', 'bands', 'pullup_bar', 'bench'].map(e => {
                    const on = it.ownEq.includes(e)
                    return <button key={e} className={'chip' + (on ? ' on' : '')} onClick={() => setI('ownEq', on ? it.ownEq.filter(x => x !== e) : [...it.ownEq, e])}>{EQLABEL[e]}</button>
                  })}
                </div>
              </Field>
            )}
            <Field label="Training days" hint="Pick the days you can actually make. You can change them later in Settings.">
              <WeekdayPick days={it.weekdays} min={2} max={5} onChange={w => setIt(s => ({ ...s, weekdays: w, daysWk: w.length }))} />
              <span className="hint num" style={{ fontSize: 12 }}>{daysLine(it.weekdays)}</span>
            </Field>
            <Field label="Injuries or pain" hint="Movements that load what you name are left out.">
              <input value={it.injuries} placeholder="e.g. left knee, lower back" onChange={e => setIt(s => ({ ...s, injuries: e.target.value.slice(0, 80) }))} />
            </Field>
            <Field label="What happened last time?">
              <Chips value={it.prevAttempt} options={Object.keys(PREVPAT)} onChange={v => setI('prevAttempt', v)} wrap />
            </Field>
            <Field label="What's driving this?">
              <Chips value={it.motive} options={Object.keys(MOTIVEPAT)} onChange={v => setI('motive', v)} wrap />
            </Field>
            <p className="hint num">{exPool(it).length} exercises fit your setup.</p>
            <button className="btn" onClick={() => go(1)}>Build my plan</button>
          </Step>
        )}

        {id === 'building' && <Building it={it} profile={profile} program={program} onDone={() => go(1)} />}

        {id === 'ready' && <Ready profile={profile} it={it} program={program} name={name} onStart={finish} onProgram={setSwapped} />}
      </div>
    </div>
  )
}

// Ads link to /?hook=<angle>&utm_…: the first screen opens on the same promise the ad made.
const HOOK_COPY = {
  checkin: { h: <>Eating less.<br />Scale won’t<br />move?</>, s: 'BeetFit measures what you really burn from your log and your scale, then fixes your calories every week.' },
  camera: { h: <>The camera<br />counts.<br />You lift.</>, s: 'Reps and form, counted on your phone. Video is never uploaded.' },
  plan: { h: <>A plan for<br />your days and<br />your kit.</>, s: 'Home with no kit, a pair of dumbbells or a full gym. Built in 2 minutes.' },
  food: { h: <>Type “egg”.<br />Done.</>, s: 'Everyday foods with real portions, even offline. Photo and barcode for the rest.' }
}

function Welcome({ onStart, onRestore, account }) {
  const [open, setOpen] = useState(null) // null | 'sync' | 'coach'
  const [linkCode, setLinkCode] = useState(false)
  const [note, setNote] = useState('')
  const [code, setCode] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [coach, setCoach] = useState(null)
  const pick = v => { haptic(); setErr(''); setCode(''); setCoach(null); setOpen(open === v ? null : v) }
  const claim = async () => {
    haptic('medium'); setErr(''); setBusy(true)
    const r = await claimPairCode(code)
    setBusy(false)
    if (r.status !== 200) return setErr(CLAIM_ERR[r.error] || 'Could not link. Check your connection.')
    if (!r.data?.profile) return setErr('Linked, but that phone has not synced a plan yet. Open BeetFit there and try again.')
    onRestore(migrate(r.data))
  }
  const peek = async () => {
    haptic('medium'); setErr(''); setBusy(true)
    const r = await coachPeek(code)
    setBusy(false)
    if (r.status !== 200) return setErr(COACH_ERR[r.error] || 'Could not check the code. Check your connection.')
    hapticSuccess(); setCoach({ code, name: r.name })
  }

  if (coach) {
    return (
      <div className="ob-welcome ob-coach">
        <div className="ob-coach-hero stk">
          <div className="ob-coach-mark"><span>{coach.name.trim().charAt(0).toUpperCase()}</span></div>
          <span className="label">Coach found</span>
          <h1>{coach.name}</h1>
          <p>BeetFit builds your program from your answers. {coach.name} sees your logs and check-ins, can message you and can change your calorie and protein targets.</p>
        </div>
        <ul className="ob-privacy stk">
          <li>Your coach sees: weight, meals, workouts, water, check-ins and pain reports.</li>
          <li>Camera video never leaves your phone, not even for your coach.</li>
          <li>Disconnect any time in Settings → Coach.</li>
        </ul>
        <button className="btn" onClick={() => onStart(coach)}>Continue with {coach.name.split(' ')[0]}</button>
        <button className="btn ghost" onClick={() => pick('coach')}>Start on my own instead</button>
      </div>
    )
  }

  const hook = HOOK_COPY[adHook()] || null
  return (
    <div className="ob-welcome">
      <div className="ob-logo"><span /><b>BeetFit</b></div>
      <div className="ob-hero stk">
        <div className="ob-stage">
          <div className="ob-glow" />
          <span className="ob-orbit o1"><Ic n="cam" className="solid" /></span>
          <span className="ob-orbit o2"><Ic n="food" className="solid" /></span>
          <span className="ob-orbit o3"><Ic n="flame" className="solid" /></span>
          <span className="ob-orbit o4"><Ic n="train" className="solid" /></span>
          <BeetMascot size={150} mood="happy" bubble="right" lines={['Hi, I’m Beet.', 'Two minutes. Promise.', 'Tap “Build my plan”.']} />
        </div>
        {hook ? <><h1>{hook.h}</h1><p className="ob-hook">{hook.s}</p></> : <h1>Your week,<br />planned. Then<br />watched.</h1>}
        <ul className="ob-feats">
          <li><span><Ic n="flame" className="solid" /></span>Calories that adjust to you</li>
          <li><span><Ic n="train" className="solid" /></span>A plan for your kit and days</li>
          <li><span><Ic n="cam" className="solid" /></span>The camera counts your reps</li>
          <li><span><Ic n="beet" className="solid" /></span>Beet knows your plan and food</li>
        </ul>
        <TourButton />
      </div>
      <button className="btn" onClick={() => onStart(null, open === 'trainer')}>Build my plan</button>
      <p className="hint ob-free">2 minutes · free to start · no card</p>
      <p className="hint ob-legal">By continuing you agree to the <a href="/terms" target="_blank" rel="noopener">Terms</a> and <a href="/privacy" target="_blank" rel="noopener">Privacy Policy</a>. Not medical advice.</p>
      <div className="ob-alt">
        <button className={'chip' + (open === 'sync' ? ' on' : '')} onClick={() => { pick('sync'); setLinkCode(false); setNote('') }}>I already have an account</button>
        <button className={'chip' + (open === 'coach' ? ' on' : '')} onClick={() => pick('coach')}>I have a coach code</button>
        <button className={'chip' + (open === 'trainer' ? ' on' : '')} onClick={() => pick('trainer')}>I coach people</button>
      </div>
      {open === 'trainer' && (
        <div className="ob-claim stk" key="trainer">
          <p className="hint">Build your own plan first (2 minutes). Then Today opens coach setup and gives you an invite code. Clients enter it; you see their logs and set their targets. Free for up to 3 clients.</p>
        </div>
      )}
      {open === 'sync' && !linkCode && (
        <div className="ob-claim stk" key="signin">
          <SignIn autoFocus onDone={r => {
            account?.onSignedIn(r)
            if (!r.doc?.data?.profile) setNote('Signed in. This account has no plan yet: tap Build my plan and it will be saved to your account.')
          }} />
          {note && <p className="hint ob-note">{note}</p>}
          <button className="ac-link" onClick={() => { haptic(); setLinkCode(true) }}>No account? Link with a code from your other phone</button>
        </div>
      )}
      {open === 'sync' && linkCode && (
        <div className="ob-claim stk" key="sync">
          <p className="hint">On your other phone: Settings → Sync & devices → Link another phone. Enter the code here.</p>
          <div className="sy-enter">
            <input inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" value={code} autoFocus
              onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))} />
            <button className="btn" disabled={code.length !== 6 || busy} onClick={claim}>{busy ? 'Linking…' : 'Link'}</button>
          </div>
          {err && <p className="sy-err">{err}</p>}
        </div>
      )}
      {open === 'coach' && (
        <div className="ob-claim stk" key="coach">
          <p className="hint">Your coach sends this with your invite. Six letters and numbers.</p>
          <div className="sy-enter">
            <input autoCapitalize="characters" autoComplete="off" spellCheck={false} placeholder="K7PQ2X" value={code} autoFocus
              onChange={e => setCode(cleanCode(e.target.value))} />
            <button className="btn" disabled={!CODE_RE.test(code) || busy} onClick={peek}>{busy ? 'Checking…' : 'Connect'}</button>
          </div>
          {err && <p className="sy-err">{err}</p>}
        </div>
      )}
      <ul className="ob-trust">
        <li><Ic n="phone" /><span>Camera tracking runs on your phone, never uploaded</span></li>
        <li><Ic n="lock" className="solid" /><span>Data stays on this device unless you sign in. Export or erase any time</span></li>
        <li><Ic n="cam" /><span>Meal photos go to Google Gemini only when you tap the shutter</span></li>
      </ul>
      <p className="hint" style={{ textAlign: 'center', fontSize: 11.5 }}>Not medical advice. Check with a physician before starting a new program.</p>
    </div>
  )
}

const ROW_IC = ['check', 'weight', 'target', 'today', 'cam', 'flame']

function Building({ it, profile, program, onDone }) {
  const kcal = macros(profile).kcal
  const pool = exPool(it).length
  const rows = [
    'Reading your answers',
    `Filtering the library → ${pool} exercises fit ${it.loc === 'gym' ? 'the gym' : 'home'}`,
    it.injuries.trim() ? `Leaving out movements that load: ${it.injuries.trim()}` : 'No injuries flagged',
    `One exercise per movement pattern → ${program.length} days`,
    `${program.flatMap(d => d.exercises).filter(e => e.trackerId).length} exercises set up for camera counting`,
    `Mifflin-St Jeor → ${kcal} kcal a day`
  ]
  const [n, setN] = useState(0)
  useEffect(() => {
    if (n >= rows.length) { const t = setTimeout(onDone, S16 * 6); return () => clearTimeout(t) }
    const t = setTimeout(() => { setN(x => x + 1); haptic() }, S16 * 4)
    return () => clearTimeout(t)
  }, [n]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="ob-build">
      <BeetMascot size={110} mood={n >= rows.length ? 'cheer' : 'think'} tap={false} />
      <h2>{n >= rows.length ? 'Done.' : 'Building your program'}</h2>
      <div className="ob-build-bar"><i style={{ transform: `scaleX(${n / rows.length})` }} /></div>
      <ul>
        {rows.slice(0, n).map((r, k) => <li key={r}><i><Ic n={ROW_IC[k]} /></i> {r}</li>)}
      </ul>
    </div>
  )
}

function Ready({ profile, it, program, name, onStart, onProgram }) {
  const m = macros(profile)
  const kcal = useCountUp(m.kcal, 900)
  const why = planWhy(it, program)
  const when = eta(profile), r = Math.abs(realRate(profile))
  const paceLine = when ? `${(+profile.targetKg).toFixed(1)} kg by ~${when.date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} · ${profile.goal === 'gain' ? '+' : '−'}${r.toFixed(2)} kg/week` : paceInfo(profile, it).line
  return (
    <Step title={`${name ? name + ', y' : 'Y'}our plan is ready`} sub={`${program.length} training days${when ? ` · about ${when.weeks} weeks to target` : ''}`}>
      <div className="ob-ready-beet"><BeetMascot size={96} mood="cheer" bubble="right" lines={['Day 1 is the hard one.', 'I’ll be on Today.', 'Let’s go!']} /></div>
      <div className="card ob-kcal">
        <span className="label">Daily target</span>
        <div className="ob-kcal-row">
          <MacroRing kcal={kcal} p={m.protein} c={m.carbs} f={m.fat} size={120} label="kcal / day" />
          <div className="ob-kcal-r"><MacroChips p={m.protein} c={m.carbs} f={m.fat} /><small className="hint">grams a day</small></div>
        </div>
        <p className="hint num">You burn about {tdee(profile)} kcal a day (activity: {profile.activity}){m.kcal !== tdee(profile) ? `. Eating ${Math.abs(tdee(profile) - m.kcal)} ${m.kcal < tdee(profile) ? 'under' : 'over'} it sets the pace below.` : '.'}</p>
      </div>
      <div className="card ob-pace">
        <span className="label">Where this gets you</span>
        <b className="num">{paceLine}</b>
        <p className="hint">{targetNote(profile) || 'Your calories are set for exactly this pace.'} After two weeks of logging, BeetFit measures what you really burn and keeps the date honest.</p>
      </div>
      <div className="card">
        <span className="label">Now → target</span>
        <BodyFigure sex={profile.sex} heightCm={profile.heightCm} startKg={profile.weightKg} currentKg={profile.weightKg} targetKg={profile.targetKg} goal={profile.goal} show="target" height={220} />
        <div className="bf-legend"><span><i className="now" />now {profile.weightKg} kg</span><span><i className="tgt" />{when ? `in ${when.weeks} weeks` : 'target'} {profile.targetKg} kg</span></div>
      </div>
      <div className="card">
        <span className="label">Why this plan</span>
        <ul className="ob-why stk">{why.map(w => <li key={w}>{w}</li>)}</ul>
      </div>
      <div className="card">
        <span className="label">Your week</span>
        {program.map((d, i) => (
          <div className="ex-row" key={d.name}>
            <span className="ob-day num">{i + 1}</span>
            <div className="ex-main">
              <div className="ex-name">{d.name}</div>
              <div className="ex-meta ob-week-m"><span><Ic n="train" />{d.exercises.length}</span>{d.exercises.some(e => e.trackerId) && <span className="cam"><Ic n="cam" className="solid" />{d.exercises.filter(e => e.trackerId).length}</span>}<span className="ob-week-n">{d.exercises.map(e => e.name).join(' · ')}</span></div>
            </div>
          </div>
        ))}
      </div>
      <PlanReview profile={profile} intake={it} program={program} onChange={onProgram} auto />
      <button className="btn" onClick={onStart}>Start Day 1</button>
      <p className="hint" style={{ fontSize: 11.5 }}>These are formula estimates, not medical advice. Stop if you feel chest pain, dizziness or sharp joint pain.</p>
    </Step>
  )
}

/* ---------- building blocks ---------- */

function Step({ title, sub, children }) {
  return (
    <div className="page ob-page">
      <div className="hero"><span className="glow" /><h1>{title}</h1></div>
      {sub && <p className="hint">{sub}</p>}
      <div className="ob-fields stk">{children}</div>
    </div>
  )
}

function Field({ label, hint, children }) {
  return (
    <div className="ob-field">
      <span className="label">{label}</span>
      {children}
      {hint && <span className="hint" style={{ fontSize: 12 }}>{hint}</span>}
    </div>
  )
}

function Next({ onClick, disabled }) {
  return <button className="btn" disabled={disabled} onClick={onClick}>Continue</button>
}

function Chips({ value, options, onChange, wrap }) {
  return (
    <div className={'chips' + (wrap ? ' wrap' : '')}>
      {options.map(o => <button key={o} className={'chip' + (value === o ? ' on' : '')} onClick={() => onChange(o)}>{o}</button>)}
    </div>
  )
}

function Seg({ value, options, onChange }) {
  return (
    <div className="seg">
      {options.map(([v, l]) => <button key={v} className={value === v ? 'on' : ''} onClick={() => { haptic(); onChange(v) }}>{l}</button>)}
    </div>
  )
}

function Stepper({ value, min, max, step = 1, suffix = '', onChange }) {
  const set = v => { haptic(); onChange(Math.max(min, Math.min(max, Math.round(v * 10) / 10))) }
  return (
    <div className="fc-step mini">
      <button onClick={() => set(value - step)} aria-label="Less">−</button>
      <span className="num">{value}{suffix && <small>{suffix}</small>}</span>
      <button onClick={() => set(value + step)} aria-label="More">+</button>
    </div>
  )
}

function Weight({ kg, units, onChange }) {
  const shown = units === 'lb' ? Math.round(kg * KG_LB) : kg
  return (
    <input type="number" inputMode="decimal" value={shown}
      onChange={e => { const v = +e.target.value; if (!isNaN(v)) onChange(units === 'lb' ? Math.round((v / KG_LB) * 2) / 2 : v) }} />
  )
}

function Height({ cm, units, onChange }) {
  if (units === 'kg') return <input type="number" inputMode="numeric" value={cm} onChange={e => onChange(+e.target.value)} />
  const totalIn = Math.round(cm / 2.54)
  const ft = Math.floor(totalIn / 12), inch = totalIn % 12
  const set = (f, i) => onChange(Math.round((f * 12 + i) * 2.54))
  return (
    <div className="ob-ftin">
      <input type="number" inputMode="numeric" value={ft} onChange={e => set(+e.target.value, inch)} aria-label="Feet" /><span>ft</span>
      <input type="number" inputMode="numeric" value={inch} onChange={e => set(ft, +e.target.value)} aria-label="Inches" /><span>in</span>
    </div>
  )
}
