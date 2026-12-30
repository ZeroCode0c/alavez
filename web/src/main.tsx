/** Mounts the room. */

import { render } from 'preact';
import { App, NotARoom, tokenHere } from './app.js';
import './styles.css';

const root = document.getElementById('room');
if (root !== null) {
    const token = tokenHere();
    render(token === null ? <NotARoom /> : <App token={token} />, root);
}
