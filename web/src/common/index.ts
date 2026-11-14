// 前端公共模块的统一出口（任务 8.1）。样式请在页面入口单独 import './common/global.css'。
export { PhoneFrame, type PhoneFrameProps } from './PhoneFrame';
export {
  api,
  ApiError,
  buildUrl,
  createApiClient,
  DEFAULT_TIMEOUT_MS,
  errorMessage,
  LONG_TIMEOUT_MS,
  type ApiClient,
  type ApiErrorKind,
  type AudioRequestOptions,
  type RequestOptions,
} from './api';
export {
  parseSnapshotMessage,
  reconnectDelayMs,
  RECONNECT_DELAYS_MS,
  shouldAcceptSnapshot,
  StateSync,
  wsUrlFor,
  type StateResponse,
  type SyncView,
} from './sync';
export { getStateSync, useDemoNow, useDemoState, type DemoStateHook } from './useDemoState';
export {
  AudioQueue,
  type AudioQueueView,
  type NowPlaying,
  type PlayInput,
  type PlayOptions,
  type PlayOutcome,
  type SpeechItem,
} from './audio';
export {
  getAudioQueue,
  cancelAudio,
  installAudioUnlock,
  playAudio,
  pauseAudio,
  resumeAudio,
  replayAudio,
  setVolume,
  stopAudio,
  unlockAudio,
  useAudioQueue,
  useNowPlaying,
  type AudioQueueHook,
} from './useAudio';
export {
  checkRecordingEnv,
  currentRecordingEnv,
  httpsUrlFor,
  MAX_RECORD_SEC,
  Recorder,
  RecorderError,
  wavDurationSec,
  type RecorderErrorCode,
} from './recorder';
export { useRecorder, type UseRecorder, type UseRecorderOptions } from './useRecorder';
export {
  BROWSER_RECOGNITION_LANG,
  BROWSER_SPEECH_RATE,
  BROWSER_SYNTH_LANG,
  browserRecognize,
  getSpeechProviders,
  isBrowserRecognitionAvailable,
  isSpeechSynthesisAvailable,
  startBrowserRecognition,
  type RecognitionSession,
  type SpeechLang,
  type SpeechProviders,
} from './browserSpeech';
