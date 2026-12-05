// Position du soleil (algorithme de SunCalc, précision largement suffisante pour l'éclairage).

const RAD = Math.PI / 180;
const DAY_MS = 86400000;
const J1970 = 2440588;
const J2000 = 2451545;
const OBLIQUITY = 23.4397 * RAD;

const toDays = (date: Date) => date.valueOf() / DAY_MS - 0.5 + J1970 - J2000;

export interface SunPosition {
  /** Azimut en degrés depuis le nord, sens horaire */
  azimuth: number;
  /** Hauteur au-dessus de l'horizon en degrés */
  altitude: number;
}

export function sunPosition(date: Date, lat: number, lon: number): SunPosition {
  const d = toDays(date);
  const M = RAD * (357.5291 + 0.98560028 * d);
  const C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
  const L = M + C + RAD * 102.9372 + Math.PI;
  const dec = Math.asin(Math.sin(OBLIQUITY) * Math.sin(L));
  const ra = Math.atan2(Math.sin(L) * Math.cos(OBLIQUITY), Math.cos(L));
  const lw = RAD * -lon;
  const phi = RAD * lat;
  const H = RAD * (280.16 + 360.9856235 * d) - lw - ra;
  const altitude = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  // SunCalc donne l'azimut depuis le sud, vers l'ouest : on le ramène depuis le nord, sens horaire
  const az = Math.atan2(Math.sin(H), Math.cos(H) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi));
  return { azimuth: (az / RAD + 180 + 360) % 360, altitude: altitude / RAD };
}
