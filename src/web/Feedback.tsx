import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { api, fmtTime } from './api.ts';
import { useBusEvents } from './live.ts';
import type { AdminFeedback, FeedbackAnswers, FeedbackItemAnswer, FeedbackQuestion, FeedbackState } from '../shared/types.ts';

/** Loads the person's feedback state, refreshes it as they chat, and says when to open the wizard. */
export function useFeedback() {
  const [state, setState] = useState<FeedbackState>();
  const [open, setOpen] = useState(false);
  const asked = useRef(false);
  const load = useCallback(() => {
    void api<FeedbackState>('/feedback').then((next) => {
      setState(next);
      // Open on its own once per page load, when the server says it is time.
      if (next.prompt && !asked.current) {
        asked.current = true;
        setOpen(true);
      }
    }, () => undefined);
  }, []);
  useEffect(load, [load]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useBusEvents(
    (event) => {
      if (event.type !== 'run' || event.run.trigger !== 'user' || event.run.status !== 'succeeded') return;
      clearTimeout(timer.current);
      // Let the reply land before anything opens over it.
      timer.current = setTimeout(load, 4000);
    },
    [load],
  );
  return { state, setState, open, setOpen };
}

const isAnswered = (a?: FeedbackItemAnswer) => !!a && (a.rating != null || !!a.picks?.length || !!a.text?.trim());

/** One answer as a sentence, for the review page and the admin panel. */
function summary(q: FeedbackQuestion, a?: FeedbackItemAnswer): string {
  if (!isAnswered(a)) return '';
  const parts: string[] = [];
  if (a!.rating != null) parts.push(`${a!.rating} of 5${q.scale?.[a!.rating - 1] ? ` · ${q.scale[a!.rating - 1]}` : ''}`);
  if (a!.picks?.length) parts.push(a!.picks.map((id) => q.options?.find(([k]) => k === id)?.[1] ?? id).join(', '));
  if (a!.text?.trim()) parts.push(`“${a!.text.trim()}”`);
  return parts.join('\n');
}

function Choices({ options, value, onChange, max, single }: { options: Array<[string, string]>; value: string[]; onChange: (next: string[]) => void; max?: number; single?: boolean }) {
  const full = !!max && value.length >= max;
  return (
    <div className={`fb-choices ${single ? 'single' : ''}`} role={single ? 'radiogroup' : 'group'}>
      {options.map(([id, text]) => {
        const on = value.includes(id);
        return (
          <button
            key={id}
            type="button"
            role={single ? 'radio' : undefined}
            aria-checked={single ? on : undefined}
            aria-pressed={single ? undefined : on}
            className={`fb-choice ${on ? 'on' : ''}`}
            disabled={!single && !on && full}
            onClick={() => onChange(single ? (on ? [] : [id]) : on ? value.filter((v) => v !== id) : [...value, id])}
          >
            <span className={`fb-tick ${single ? 'round' : ''}`} aria-hidden="true">
              {on && <Check size={12} strokeWidth={3} />}
            </span>
            {text}
          </button>
        );
      })}
    </div>
  );
}

function Question({ q, a, onChange }: { q: FeedbackQuestion; a: FeedbackItemAnswer; onChange: (patch: FeedbackItemAnswer) => void }) {
  return (
    <>
      <h3 className="fb-q">{q.title}</h3>
      {q.context && <p className="fb-context">{q.context}</p>}
      {q.kind === 'scale' && q.scale && (
        <div className="fb-scale" role="radiogroup" aria-label={q.title}>
          {q.scale.map((text, i) => (
            <button
              key={text}
              type="button"
              role="radio"
              aria-checked={a.rating === i + 1}
              className={`fb-scale-btn ${a.rating === i + 1 ? 'on' : ''}`}
              onClick={() => onChange({ rating: a.rating === i + 1 ? null : i + 1 })}
            >
              <span className="fb-scale-n">{i + 1}</span>
              <span className="fb-scale-t">{text}</span>
            </button>
          ))}
        </div>
      )}
      {q.options && q.kind !== 'text' && (
        <>
          {q.kind === 'scale' && <p className="fb-sub">What stood out? Pick any.</p>}
          {q.max && <p className="fb-sub">{a.picks?.length ? `${a.picks.length} of ${q.max} picked.` : `Pick up to ${q.max === 3 ? 'three' : q.max}.`}</p>}
          <Choices options={q.options} value={a.picks ?? []} max={q.max} single={q.kind === 'single'} onChange={(picks) => onChange({ picks })} />
        </>
      )}
      {q.kind === 'text' ? (
        <textarea className="fb-comment" rows={6} maxLength={5000} value={a.text ?? ''} placeholder={q.placeholder} onChange={(e) => onChange({ text: e.target.value })} autoFocus />
      ) : (
        q.placeholder && <input className="fb-note" value={a.text ?? ''} maxLength={1000} placeholder={`${q.placeholder} (optional)`} onChange={(e) => onChange({ text: e.target.value })} />
      )}
    </>
  );
}

/** The beta feedback wizard. Every change saves; closing keeps the draft. */
export function FeedbackWizard({ state, onState, onClose }: { state: FeedbackState; onState: (s: FeedbackState) => void; onClose: () => void }) {
  const questions = state.questions;
  const sent = state.feedback?.status === 'submitted';
  const [answers, setAnswers] = useState<FeedbackAnswers>(() => ({ items: { ...state.feedback?.answers.items }, contactOk: !!state.feedback?.answers.contactOk }));
  const [step, setStep] = useState(() => Math.min(state.feedback?.step ?? 0, questions.length));
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [thanks, setThanks] = useState<'' | 'sent' | 'updated'>('');
  const [busy, setBusy] = useState(false);
  const dirty = useRef(false);
  const latest = useRef({ answers, step });
  latest.current = { answers, step };

  const save = useCallback(
    async (submit = false) => {
      setSaved('saving');
      try {
        const next = await api<FeedbackState>('/feedback', 'PUT', { ...latest.current, ...(submit ? { submit: true } : {}) });
        dirty.current = false;
        onState(next);
        setSaved('saved');
        return true;
      } catch {
        setSaved('error');
        return false;
      }
    },
    [onState],
  );

  // Save shortly after each change, so closing the tab loses nothing.
  useEffect(() => {
    if (!dirty.current) return;
    const t = setTimeout(() => void save(), 700);
    return () => clearTimeout(t);
  }, [answers, step, save]);

  const edit = (id: string, patch: FeedbackItemAnswer) => {
    dirty.current = true;
    setAnswers((a) => ({ ...a, items: { ...a.items, [id]: { ...a.items[id], ...patch } } }));
  };
  const go = (to: number) => {
    dirty.current = true;
    setStep(Math.max(0, Math.min(questions.length, to)));
  };

  const close = async () => {
    if (dirty.current) await save();
    // Closing an unsent wizard counts as "later", so it asks again only once.
    if (!sent && !thanks) void api<FeedbackState>('/feedback/dismiss', 'POST').then(onState, () => undefined);
    onClose();
  };

  const send = async () => {
    setBusy(true);
    const again = sent;
    const ok = await save(true);
    setBusy(false);
    if (ok) setThanks(again ? 'updated' : 'sent');
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && void close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const last = step === questions.length;
  const current = questions[step];
  const answered = questions.map((q) => isAnswered(answers.items[q.id]));

  let body;
  if (thanks)
    body = (
      <div className="fb-thanks">
        <span className="fb-thanks-mark" aria-hidden="true">
          <Check size={22} strokeWidth={2.5} />
        </span>
        <h3>{thanks === 'updated' ? 'Feedback updated' : 'Feedback sent'}</h3>
        <p className="muted">Thank you. We read every answer. You can come back and change it any time from the Feedback button.</p>
      </div>
    );
  else if (current) body = <Question q={current} a={answers.items[current.id] ?? {}} onChange={(patch) => edit(current.id, patch)} />;
  else
    body = (
      <>
        <h3 className="fb-q">{sent ? 'Your feedback' : 'Ready to send?'}</h3>
        <dl className="fb-review">
          {questions.map((q, i) => {
            const text = summary(q, answers.items[q.id]);
            return (
              <div key={q.id} className="fb-review-row">
                <dt>
                  <button type="button" className="link" onClick={() => go(i)}>
                    {q.title}
                  </button>
                </dt>
                <dd className={`fb-pre ${text ? '' : 'muted'}`}>{text || 'Skipped'}</dd>
              </div>
            );
          })}
        </dl>
        <label className="inline fb-contact">
          <input
            type="checkbox"
            checked={answers.contactOk}
            onChange={(e) => {
              dirty.current = true;
              setAnswers((a) => ({ ...a, contactOk: e.target.checked }));
            }}
          />{' '}
          You can contact me about my feedback
        </label>
      </>
    );

  return (
    <div className="backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && void close()}>
      <div className="dialog fb-dialog" role="dialog" aria-modal="true" aria-labelledby="fb-title">
        <div className="dialog-head">
          <h2 id="fb-title">Help shape OpenDeck</h2>
          <span className="fb-saved muted small" aria-live="polite">
            {saved === 'saving' ? 'Saving…' : saved === 'saved' ? 'Saved' : saved === 'error' ? 'Not saved, check your connection' : ''}
          </span>
          <button className="icon" aria-label="Close" onClick={() => void close()}>
            <X size={16} />
          </button>
        </div>
        {!thanks && (
          <>
            <p className="muted small fb-intro">
              {sent
                ? 'You sent this already. Change anything and send it again.'
                : `You're one of our first testers. These ${questions.length} questions are about how you've used OpenDeck; skip any you like. It saves as you go.`}
            </p>
            <ol className="fb-steps" aria-label="Steps">
              {[...questions.map((q) => q.title), 'Review'].map((title, i) => (
                <li key={i}>
                  <button
                    type="button"
                    className={`fb-step ${i === step ? 'on' : ''} ${answered[i] ? 'done' : ''}`}
                    aria-current={i === step ? 'step' : undefined}
                    aria-label={`${i + 1}. ${title}`}
                    title={title}
                    onClick={() => go(i)}
                  />
                </li>
              ))}
            </ol>
          </>
        )}
        <div className="fb-body" key={thanks ? 'thanks' : step}>
          {body}
        </div>
        <div className="dialog-actions fb-actions">
          {thanks ? (
            <>
              <button onClick={() => (setThanks(''), go(0))}>Keep editing</button>
              <button className="primary" onClick={() => void close()}>
                Done
              </button>
            </>
          ) : (
            <>
              <span className="muted small fb-count">{last ? 'Review' : `Question ${step + 1} of ${questions.length}`}</span>
              {step > 0 && <button onClick={() => go(step - 1)}>Back</button>}
              {last ? (
                <button className="primary" disabled={busy} onClick={() => void send()}>
                  {busy ? 'Sending…' : sent ? 'Update feedback' : 'Send feedback'}
                </button>
              ) : (
                <button className="primary" onClick={() => go(step + 1)}>
                  {answered[step] ? 'Next' : 'Skip'}
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** One person's answers, each under the question as they saw it. Shown to admins in the People list. */
export function FeedbackAnswers({ entry }: { entry: AdminFeedback }) {
  return (
    <div className="fb-card">
      <header>
        <span className={`pill ${entry.status === 'submitted' ? 'ok' : 'warn'}`}>{entry.status === 'submitted' ? 'sent' : 'draft, not sent yet'}</span>
        {entry.answers.contactOk && <span className="pill">ok to contact</span>}
        <span className="muted small">
          {entry.messages} {entry.messages === 1 ? 'message' : 'messages'} over {entry.activeDays} {entry.activeDays === 1 ? 'day' : 'days'} · updated {fmtTime(entry.updatedAt)}
        </span>
      </header>
      <dl className="fb-review">
        {entry.questions.map((q) => (
          <div key={q.id} className="fb-review-row">
            <dt>{q.title}</dt>
            <dd className="fb-pre">{summary(q, entry.answers.items[q.id]) || '—'}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}
