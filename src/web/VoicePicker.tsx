import { useEffect, useRef, useState } from 'react';
import { Pause, Play } from 'lucide-react';
import { api } from './api.ts';
import type { VoiceMode } from '../shared/channels.ts';

export interface VoiceOption {
  id: string;
  name: string;
  description: string;
  gender: string;
  language: string;
}

let catalog: Promise<{ available: boolean; voices: VoiceOption[]; error?: string }> | null = null;
const loadVoices = () => (catalog ??= api<{ available: boolean; voices: VoiceOption[]; error?: string }>('/voices').catch((e) => {
  catalog = null;
  return { available: false, voices: [], error: String(e?.message ?? e) };
}));

export const DEFAULT_VOICE = 'af_heart';

const MODES: Array<[VoiceMode, string]> = [
  ['mirror', 'Voice note when they send one'],
  ['always', 'Always reply with a voice note'],
  ['off', 'Text only'],
];

/** How a WhatsApp or Telegram agent answers out loud, and in which voice. */
export function VoicePicker({ mode, voiceId, onChange }: { mode: VoiceMode; voiceId: string; onChange: (patch: { voice?: VoiceMode; voiceId?: string }) => void }) {
  const [voices, setVoices] = useState<VoiceOption[]>([]);
  const [error, setError] = useState<string>();
  const [playing, setPlaying] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    void loadVoices().then((r) => {
      setVoices(r.voices);
      if (!r.available) setError(r.error ?? 'Voice messages are not available on this server yet.');
    });
    return () => audio.current?.pause();
  }, []);

  const listen = (id: string) => {
    if (playing === id) {
      audio.current?.pause();
      setPlaying(null);
      return;
    }
    audio.current?.pause();
    const player = new Audio(`/api/voices/${id}/sample`);
    audio.current = player;
    setLoading(id);
    player.oncanplay = () => setLoading(null);
    player.onplaying = () => setLoading(null);
    player.onended = () => setPlaying(null);
    player.onerror = () => {
      setLoading(null);
      setPlaying(null);
      setError('That sample could not be played. Try again in a moment.');
    };
    setPlaying(id);
    void player.play().catch(() => setPlaying(null));
  };

  return (
    <div className="voice-picker">
      <label>
        Voice replies
        <select value={mode} onChange={(e) => onChange({ voice: e.target.value as VoiceMode })}>
          {MODES.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <small className="muted">Voice messages people send are always written down for the agent, whatever you pick here.</small>
      </label>
      {mode !== 'off' && (
        <>
          <div className="voice-grid" role="radiogroup" aria-label="Agent's voice">
            {voices.map((v) => (
              <div key={v.id} className={`voice-card ${(voiceId || DEFAULT_VOICE) === v.id ? 'on' : ''}`}>
                <button type="button" role="radio" aria-checked={(voiceId || DEFAULT_VOICE) === v.id} className="voice-pick" onClick={() => onChange({ voiceId: v.id })}>
                  <strong>{v.name}</strong>
                  <small>{v.description}</small>
                </button>
                <button type="button" className="icon voice-play" aria-label={`${playing === v.id ? 'Stop' : 'Listen to'} ${v.name}`} title={playing === v.id ? 'Stop' : 'Listen'} onClick={() => listen(v.id)}>
                  {loading === v.id ? <span className="spinner" /> : playing === v.id ? <Pause size={14} /> : <Play size={14} />}
                </button>
              </div>
            ))}
          </div>
          <small className="muted">
            The agent answers in the language it was spoken to. This voice is used for English; Spanish, French, Italian and Portuguese get a matching natural voice,
            and Arabic, Dutch and German a standard one.
          </small>
        </>
      )}
      {error && <p className="error small">{error}</p>}
    </div>
  );
}
