/* Jest 环境没有原生二进制，统一 mock 带 TurboModule 的依赖。 */
jest.mock('react-native-document-picker', () => ({
  pick: jest.fn(async () => null),
  types: { all: ['public.item'] },
  isCancel: jest.fn(() => false),
}));

jest.mock('react-native-fs', () => ({
  DocumentDirectoryPath: '/tmp',
  CachesDirectoryPath: '/tmp',
  ExternalDirectoryPath: '/tmp',
  writeFile: jest.fn(async () => undefined),
  readFile: jest.fn(async () => ''),
  unlink: jest.fn(async () => undefined),
  exists: jest.fn(async () => false),
  mkdir: jest.fn(async () => undefined),
}));

jest.mock('react-native-share', () => ({
  default: { open: jest.fn(async () => undefined) },
  open: jest.fn(async () => undefined),
}));

jest.mock('react-native-video', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: React.forwardRef((props, ref) => React.createElement(View, { ...props, ref })),
  };
});

jest.mock('react-native-webrtc', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    RTCView: React.forwardRef((props, ref) => React.createElement(View, { ...props, ref })),
    mediaDevices: { getUserMedia: jest.fn(async () => ({ toURL: () => 'mock', getTracks: () => [] })) },
    RTCPeerConnection: jest.fn(() => ({
      addTrack: jest.fn(), addTransceiver: jest.fn(() => ({ sender: {} })),
      createOffer: jest.fn(async () => ({ type: 'offer', sdp: '' })),
      createAnswer: jest.fn(async () => ({ type: 'answer', sdp: '' })),
      setLocalDescription: jest.fn(async () => undefined),
      setRemoteDescription: jest.fn(async () => undefined),
      addIceCandidate: jest.fn(async () => undefined),
      getSenders: jest.fn(() => []), close: jest.fn(),
    })),
    RTCSessionDescription: jest.fn((x) => x),
    RTCIceCandidate: jest.fn((x) => x),
    registerGlobals: jest.fn(),
  };
});

jest.mock('react-native-audio-recorder-player', () => ({
  default: class {
    async startRecorder() { return '/tmp/mock.m4a'; }
    async stopRecorder() { return '/tmp/mock.m4a'; }
    addRecordBackListener() {}
    removeRecordBackListener() {}
  },
}));
