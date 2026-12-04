// Znak Demo Fit: otwarty pierścień (talerz, pierścień kalorii) z literą „F” w kolorze akcentu marki (#4F6BED).
// Rysowany, nie obrazek, więc bierze kolor z motywu i jest ostry w każdym rozmiarze.
import { APP } from '../lib/config.js'

export function BrandMark({ size = 40, className = '' }) {
  return <svg className={'hc-mark ' + className} width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
    <circle className="hc-ring" cx="32" cy="32" r="26" fill="none" strokeWidth="5.5" strokeLinecap="round" strokeDasharray="122.5 163.4" transform="rotate(-90 32 32)" />
    <g className="hc-h" fill="none" strokeWidth="7.5" strokeLinecap="round" strokeLinejoin="round"><path d="M26 45V20h15" /><path d="M26 32.5h11" /></g>
  </svg>
}
export function BrandLockup({ size = 40 }) {
  return <div className="hc-lockup"><BrandMark size={size} /><div className="hc-word" aria-label={APP.name}><b>{APP.brand}</b><span>{APP.suffix}</span></div></div>
}
