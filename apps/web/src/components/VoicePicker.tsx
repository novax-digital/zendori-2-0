'use client';

import { useRef, useState } from 'react';
import Button from './ui/Button';

// Voice selection with an inline preview: the xAI stock voices, grouped by
// gender, and a play button per selection. Samples are pre-generated MP3s under
// /voice-samples/<voice>.mp3 (scripts/generate-voice-samples.ts in apps/worker,
// same voice list); a custom voice id has none and gets a disabled button.

type XaiVoice = { id: string; label: string; gender: 'female' | 'male'; description?: string };

/** GET /v1/tts/voices (2026-12-02): 28 voices, all multilingual. */
export const XAI_VOICES: XaiVoice[] = [
  { id: 'eve', label: 'Eve', gender: 'female', description: 'klar und freundlich' },
  { id: 'ara', label: 'Ara', gender: 'female', description: 'warm und lebendig' },
  { id: 'aurora', label: 'Aurora', gender: 'female' },
  { id: 'carina', label: 'Carina', gender: 'female' },
  { id: 'celeste', label: 'Celeste', gender: 'female' },
  { id: 'iris', label: 'Iris', gender: 'female' },
  { id: 'liora', label: 'Liora', gender: 'female' },
  { id: 'luna', label: 'Luna', gender: 'female' },
  { id: 'ursa', label: 'Ursa', gender: 'female' },
  { id: 'rex', label: 'Rex', gender: 'male', description: 'ruhig und sachlich' },
  { id: 'sal', label: 'Sal', gender: 'male', description: 'gelassen und tief' },
  { id: 'leo', label: 'Leo', gender: 'male', description: 'energisch und direkt' },
  { id: 'altair', label: 'Altair', gender: 'male' },
  { id: 'atlas', label: 'Atlas', gender: 'male' },
  { id: 'castor', label: 'Castor', gender: 'male' },
  { id: 'cosmo', label: 'Cosmo', gender: 'male' },
  { id: 'helios', label: 'Helios', gender: 'male' },
  { id: 'helix', label: 'Helix', gender: 'male' },
  { id: 'kepler', label: 'Kepler', gender: 'male' },
  { id: 'lumen', label: 'Lumen', gender: 'male' },
  { id: 'lux', label: 'Lux', gender: 'male' },
  { id: 'naksh', label: 'Naksh', gender: 'male' },
  { id: 'orion', label: 'Orion', gender: 'male' },
  { id: 'perseus', label: 'Perseus', gender: 'male' },
  { id: 'rigel', label: 'Rigel', gender: 'male' },
  { id: 'sirius', label: 'Sirius', gender: 'male' },
  { id: 'zagan', label: 'Zagan', gender: 'male' },
  { id: 'zenith', label: 'Zenith', gender: 'male' },
];

const VOICE_GROUPS: { gender: XaiVoice['gender']; label: string }[] = [
  { gender: 'female', label: 'Weibliche Stimmen' },
  { gender: 'male', label: 'Männliche Stimmen' },
];

export default function VoicePicker({
  id,
  name,
  defaultVoice,
}: {
  id: string;
  name: string;
  defaultVoice: string;
}) {
  const [voice, setVoice] = useState(defaultVoice);
  const [playing, setPlaying] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);

  const known = XAI_VOICES.some((v) => v.id === voice);
  // Samples for the stock voices are committed under public/voice-samples
  // (served from the CDN — an fs check would falsely disable them on Vercel,
  // where static assets are not in the function filesystem). Custom voice ids
  // have no sample; audio.onerror keeps a missing file harmless besides that.
  const hasSample = known;

  function togglePlay(): void {
    if (playing) {
      audioRef.current?.pause();
      setPlaying(false);
      return;
    }
    // Recreate per play: the src depends on the currently selected voice.
    const audio = new Audio(`/voice-samples/${encodeURIComponent(voice)}.mp3`);
    audioRef.current?.pause();
    audioRef.current = audio;
    audio.onended = () => setPlaying(false);
    audio.onerror = () => setPlaying(false);
    void audio.play().then(
      () => setPlaying(true),
      () => setPlaying(false)
    );
  }

  return (
    <div className="agents-voice-picker">
      <select
        id={id}
        name={name}
        value={voice}
        onChange={(e) => {
          audioRef.current?.pause();
          setPlaying(false);
          setVoice(e.target.value);
        }}
      >
        {VOICE_GROUPS.map((group) => (
          <optgroup key={group.gender} label={group.label}>
            {XAI_VOICES.filter((v) => v.gender === group.gender).map((v) => (
              <option key={v.id} value={v.id}>
                {v.description ? `${v.label} — ${v.description}` : v.label}
              </option>
            ))}
          </optgroup>
        ))}
        {!known ? <option value={voice}>{voice} (eigene Stimme)</option> : null}
      </select>
      <Button
        type="button"
        onClick={togglePlay}
        disabled={!hasSample}
        title={hasSample ? 'Hörprobe abspielen' : 'Für diese Stimme ist noch keine Hörprobe hinterlegt.'}
        aria-label={playing ? 'Hörprobe stoppen' : 'Hörprobe abspielen'}
      >
        {playing ? 'Stopp' : 'Anhören'}
      </Button>
    </div>
  );
}
