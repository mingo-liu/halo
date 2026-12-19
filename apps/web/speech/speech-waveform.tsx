import { useEffect, useRef, useState } from 'react';

export function SpeechWaveform({ listening }: { listening: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [reducedMotion, setReducedMotion] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);

  useEffect(() => {
    const preference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(preference.matches);
    preference.addEventListener('change', update);
    return () => preference.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const element = canvas.current;
    const drawing = element?.getContext('2d');
    if (!element || !drawing) return;
    let disposed = false;
    let stream: MediaStream | undefined;
    let audio: AudioContext | undefined;
    let source: MediaStreamAudioSourceNode | undefined;
    let frame = 0;
    let width = 0;
    let height = 0;
    const levels: number[] = [];

    function draw(progress = 0, liveLevel = 0) {
      if (!element || !drawing) return;
      drawing.clearRect(0, 0, width, height);
      drawing.strokeStyle = color;
      drawing.lineWidth = 2;
      drawing.lineCap = 'round';
      const count = Math.max(1, Math.floor(width / 5));
      for (let index = 0; index < count; index++) {
        const current = levels[levels.length - count + index] ?? 0;
        const next = levels[levels.length - count + index + 1] ?? (index === count - 1 ? liveLevel : 0);
        const value = current + (next - current) * progress;
        const x = (index + .5) * width / count;
        const extent = Math.max(.1, value * (height - 8) / 2);
        drawing.globalAlpha = Math.min(1, (index + 1) / 10, (count - index) / 10) * (.4 + value * .4);
        drawing.beginPath();
        drawing.moveTo(x, height / 2 - extent);
        drawing.lineTo(x, height / 2 + extent);
        drawing.stroke();
      }
      drawing.globalAlpha = 1;
    }

    let color = getComputedStyle(element).color;
    const updateColor = () => { color = getComputedStyle(element).color; draw(); };
    const theme = new MutationObserver(updateColor);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const scheme = document.querySelector('meta[name="color-scheme"]');
    if (scheme) theme.observe(scheme, { attributes: true, attributeFilter: ['content'] });
    const dark = window.matchMedia('(prefers-color-scheme: dark)');
    dark.addEventListener('change', updateColor);

    const resize = new ResizeObserver(() => {
      width = element.clientWidth;
      height = element.clientHeight;
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      element.width = Math.round(width * scale);
      element.height = Math.round(height * scale);
      drawing.setTransform(scale, 0, 0, scale, 0, 0);
      draw();
    });
    resize.observe(element);

    if (listening && !reducedMotion && navigator.mediaDevices?.getUserMedia && window.AudioContext) {
      // Meter locally; speech recognition keeps its own browser-managed audio input.
      void navigator.mediaDevices.getUserMedia({ audio: true }).then(async (input) => {
        if (disposed) { input.getTracks().forEach((track) => track.stop()); return; }
        stream = input;
        audio = new AudioContext();
        source = audio.createMediaStreamSource(input);
        const analyser = audio.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        const samples = new Uint8Array(analyser.fftSize);
        await audio.resume();
        if (disposed) return;
        const interval = 100;
        let previous: number | undefined;
        let sampledAt = 0;
        let envelope = 0;
        function sample(now: number) {
          if (disposed) return;
          frame = requestAnimationFrame(sample);
          if (previous === undefined) { previous = now; sampledAt = now; }
          const elapsed = now - previous;
          previous = now;
          analyser.getByteTimeDomainData(samples);
          let energy = 0;
          for (const value of samples) energy += ((value - 128) / 128) ** 2;
          const level = Math.min(1, Math.max(0, Math.sqrt(energy / samples.length) - .015) * 6);
          envelope += (level - envelope) * (1 - Math.exp(-elapsed / 70));
          // Keep the history pace independent of display refresh rate; interpolate each frame.
          // Drop the backlog after a suspended tab instead of replaying missed frames.
          sampledAt = Math.max(sampledAt, now - 3 * interval);
          while (now - sampledAt >= interval) {
            levels.push(envelope);
            if (levels.length > Math.ceil(width / 5)) levels.shift();
            sampledAt += interval;
          }
          draw((now - sampledAt) / interval, envelope);
        }
        frame = requestAnimationFrame(sample);
      }).catch(() => {
        // A missing meter must not interrupt browser speech recognition.
        stream?.getTracks().forEach((track) => track.stop());
        source?.disconnect();
        if (audio && audio.state !== 'closed') void audio.close().catch(() => {});
      });
    }

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resize.disconnect();
      theme.disconnect();
      dark.removeEventListener('change', updateColor);
      stream?.getTracks().forEach((track) => track.stop());
      source?.disconnect();
      if (audio && audio.state !== 'closed') void audio.close().catch(() => {});
    };
  }, [listening, reducedMotion]);

  return <canvas ref={canvas} className="speech-waveform" aria-hidden="true" />;
}
