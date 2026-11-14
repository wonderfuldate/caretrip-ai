import '../common/global.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { installAudioUnlock, PhoneFrame } from '../common';
import { DemoBar } from '../demo/DemoBar';
import { App } from './App';

installAudioUnlock();

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <PhoneFrame label="孝行子女端" theme="child">
      <App />
    </PhoneFrame>
    <DemoBar side="child" />
  </StrictMode>,
);
