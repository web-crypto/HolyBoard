import './style.css';
import { HolyBoardGame } from './game/GameController';

const mount = document.getElementById('canvas-root');
if (mount) {
  const game = new HolyBoardGame(mount);
  game.init().catch((err) => {
    console.error('Failed to initialize HolyBoard 3D:', err);
    const loader = document.getElementById('loading-overlay');
    if (loader) {
      loader.innerHTML = `<div class="loader-box"><h2>WebGL Setup Issue</h2><p>${String(err)}</p></div>`;
    }
  });
}
