import { useEffect } from 'react';
import { Icon } from '../components/Icon.js';
import { randomId } from '../lib/ids.js';
import { appPath, appUrl } from '../lib/paths.js';
import { serverHttpOrigin } from '../lib/realtime.js';

export function Home() {
  // Wake the realtime server (free hosting sleeps when idle) while the visitor
  // reads this page, so the controller connects without the boot delay.
  useEffect(() => {
    fetch(`${serverHttpOrigin()}/api/health`, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
  }, []);
  const openDisplays = (n: number) => {
    for (let i = 0; i < n; i++) {
      window.open(appPath(`/display/${randomId('d')}`), '_blank', `popup,width=800,height=500,left=${80 + i * 60},top=${80 + i * 60}`);
    }
  };
  return (
    <main className="home">
      <div className="home-card">
        <div className="brand brand-lg">
          <span className="brand-mark" aria-hidden />
          <span className="brand-name">SyncDeck</span>
        </div>
        <p className="home-lede">
          One controller, any number of displays, one authoritative timeline. Every display measures its drift against the
          server clock and corrects itself.
        </p>
        <div className="home-actions">
          <a className="btn btn-primary btn-lg" href={appPath('/controller')}>
            Open controller
          </a>
          <button className="btn btn-lg" onClick={() => openDisplays(2)}>
            <Icon name="external" /> Open 2 display windows
          </button>
          <a className="btn btn-lg" href={appPath('/display')} target="_blank" rel="noreferrer">
            <Icon name="display" /> Open one display
          </a>
        </div>
        <ol className="home-steps">
          <li>Open the controller in this tab.</li>
          <li>Open two or more displays (other windows, tabs, or devices: <code>{appUrl('/display')}</code>).</li>
          <li>Pick a clip, press play, scrub the timeline. Watch drift per display on the controller.</li>
          <li>Throttle a display (DevTools, Network: Slow 3G) or background it and watch it correct.</li>
        </ol>
        <p className="muted small">
          Tip: put two displays side by side. The clips carry a burned-in timecode, a sweeping bar and a beep every
          second, so sync is easy to judge by eye and by ear.
        </p>
      </div>
    </main>
  );
}
