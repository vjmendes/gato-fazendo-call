const koffi = require('koffi');

// Resolve o PID (processo) dono de um HWND (identificador de janela do
// Windows) usando a API nativa GetWindowThreadProcessId via FFI (koffi não
// precisa compilar nada, usa binário pronto). É o elo que falta entre o
// "id" de uma janela que o desktopCapturer do Electron devolve
// (formato "window:<hwnd>:0") e o processo que a captura de áudio isolada
// (loopback-capture) precisa saber pra filtrar só aquele app.
const user32 = koffi.load('user32.dll');
const HANDLE = koffi.pointer('HANDLE', koffi.opaque());
const HWND = koffi.alias('HWND', HANDLE);
const GetWindowThreadProcessId = user32.func(
  'uint32_t __stdcall GetWindowThreadProcessId(HWND hWnd, _Out_ uint32_t *lpdwProcessId)'
);

function getPidFromHwnd(hwndNumber) {
  const hwnd = koffi.as(hwndNumber, 'HWND');
  const pidOut = [0];
  GetWindowThreadProcessId(hwnd, pidOut);
  return pidOut[0] || null;
}

// Extrai o HWND numérico de um id de fonte do desktopCapturer, se for uma
// janela ("window:12345:0"). Fontes de tela inteira ("screen:0:0") não têm
// HWND — nesse caso não dá pra isolar áudio por processo, só por sistema.
function getPidFromSourceId(sourceId) {
  if (!sourceId.startsWith('window:')) return null;
  const hwndNumber = Number(sourceId.split(':')[1]);
  if (!Number.isFinite(hwndNumber)) return null;
  return getPidFromHwnd(hwndNumber);
}

module.exports = { getPidFromSourceId };
