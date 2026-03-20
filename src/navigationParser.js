/**
 * navigationParser.js
 * 
 * Parses Google Maps navigation notification text into structured data
 * that maps to the Chronos navigation packet fields.
 * 
 * Google Maps notification patterns observed:
 *   - "Turn left in 200 m · Church Street"
 *   - "In 500 m, turn right"  
 *   - "Head north on Main St"
 *   - "Take the 2nd exit at the roundabout"
 *   - "Continue straight for 1.2 km"
 *   - "Turn right onto MG Road · 3 min · 1.5 km"
 *   - "Arrive at destination"
 *   - "In 200 m, keep left to stay on NH44"
 * 
 * The notification has two parts:
 *   - title: usually the app name "Maps" or short direction like "Turn left"
 *   - text: the detailed instruction with distance and street
 * 
 * Maps to Chronos Navigation struct:
 *   title     → distance to next turn point (e.g., "200 m")
 *   directions → current instruction/street (e.g., "Turn left · Church St")
 *   duration  → time remaining to destination
 *   distance  → total distance remaining
 *   eta       → estimated time of arrival
 *   speed     → current speed (not available from notifications)
 */

/**
 * @typedef {Object} ParsedNavigation
 * @property {string} title - Distance to next maneuver (e.g., "200 m")
 * @property {string} directions - Turn instruction and/or street name
 * @property {string} duration - Time remaining (from notification sub-text)
 * @property {string} distance - Total distance remaining
 * @property {string} eta - ETA string
 * @property {string} speed - Speed (empty - not available from notifications)
 * @property {string} rawTitle - Raw notification title
 * @property {string} rawText - Raw notification text
 */

// ─── Distance extraction regex ─────────────────────────────────────────────────
// Matches patterns like "200 m", "1.5 km", "0.3 mi", "500 ft", "200 meters"
const DISTANCE_REGEX = /(\d+(?:\.\d+)?)\s*(m|km|mi|ft|meters|kilometres|kilometers|miles|feet)\b/i;

// ─── Direction keywords ────────────────────────────────────────────────────────
const DIRECTION_KEYWORDS = [
  'turn left',
  'turn right',
  'slight left',
  'slight right',
  'sharp left',
  'sharp right',
  'keep left',
  'keep right',
  'head north',
  'head south',
  'head east',
  'head west',
  'head northeast',
  'head northwest',
  'head southeast',
  'head southwest',
  'continue straight',
  'continue on',
  'make a u-turn',
  'u-turn',
  'take the exit',
  'take exit',
  'merge onto',
  'merge left',
  'merge right',
  'at the roundabout',
  'enter the roundabout',
  'exit the roundabout',
  'arrive at',
  'you have arrived',
  'destination',
];

/**
 * Extract the distance-to-next-maneuver from notification text.
 * @param {string} text - Notification text
 * @returns {{ distance: string, remaining: string }} Extracted distance and remaining text
 */
function extractDistance(text) {
  // Pattern: "In 200 m, turn right" → distance = "200 m"
  const inPattern = /\b[Ii]n\s+(\d+(?:\.\d+)?)\s*(m|km|mi|ft)\b/;
  const inMatch = text.match(inPattern);
  if (inMatch) {
    const distance = `${inMatch[1]} ${inMatch[2]}`;
    const remaining = text.replace(inMatch[0], '').replace(/^[\s,·]+/, '').trim();
    return { distance, remaining };
  }

  // Pattern: "Turn left in 200 m" → distance = "200 m"
  const afterInPattern = /\b[Ii]n\s+(\d+(?:\.\d+)?)\s*(m|km|mi|ft)\b/;
  const generalMatch = text.match(DISTANCE_REGEX);
  if (generalMatch) {
    const distance = `${generalMatch[1]} ${generalMatch[2]}`;
    const remaining = text.replace(generalMatch[0], '').replace(/[\s·]+$/, '').trim();
    return { distance, remaining };
  }

  return { distance: '', remaining: text };
}

/**
 * Extract direction instruction from notification text.
 * @param {string} text - Notification text  
 * @returns {string} Direction instruction
 */
function extractDirection(text) {
  const lower = text.toLowerCase();
  for (const keyword of DIRECTION_KEYWORDS) {
    if (lower.includes(keyword)) {
      return keyword.charAt(0).toUpperCase() + keyword.slice(1);
    }
  }
  return text.substring(0, 30); // Fallback: first 30 chars
}

/**
 * Extract street name from notification text.
 * Common patterns:
 *   - "onto Church Street" → "Church Street"
 *   - "on MG Road" → "MG Road"
 *   - Text after "·" separator → street name
 * @param {string} text - Notification text
 * @returns {string} Street name or empty string
 */
function extractStreet(text) {
  // Pattern: "onto <street>" or "on <street>"
  const ontoMatch = text.match(/\b(?:onto|on)\s+(.+?)(?:\s*·|\s*$)/i);
  if (ontoMatch) {
    return ontoMatch[1].trim();
  }

  // Pattern: text after "·" separator (Google Maps uses middle dot)
  const parts = text.split(/[·•]/);
  if (parts.length > 1) {
    return parts[parts.length - 1].trim();
  }

  return '';
}

/**
 * Parse ETA / duration / total distance from the notification sub-text.
 * Google Maps sometimes sends these as separate parts:
 *   "3 min · 1.5 km" or "ETA 10:35 AM"
 * 
 * @param {string} subText - Notification sub-text (content text, not title)
 * @returns {{ duration: string, totalDistance: string, eta: string }}
 */
function parseSubText(subText) {
  if (!subText) return { duration: '', totalDistance: '', eta: '' };

  const parts = subText.split(/[·•]/).map(p => p.trim());
  let duration = '';
  let totalDistance = '';
  let eta = '';

  for (const part of parts) {
    // Time patterns: "3 min", "1 hr 20 min", "15 minutes"
    if (/\d+\s*(min|hr|hour|minute|second)/i.test(part)) {
      duration = part;
    }
    // ETA patterns: "10:35", "10:35 AM", "ETA 10:35"
    else if (/\d{1,2}:\d{2}/i.test(part)) {
      eta = part.replace(/^ETA\s*/i, '');
    }
    // Distance patterns: "1.5 km", "200 m"
    else if (DISTANCE_REGEX.test(part)) {
      totalDistance = part;
    }
  }

  return { duration, totalDistance, eta };
}

/**
 * Parse a Google Maps navigation notification into structured Chronos navigation data.
 * 
 * @param {string} notifTitle - Notification title (e.g., "Turn left in 200 m")
 * @param {string} notifText - Notification content text (e.g., "Church Street · 3 min · 1.5 km")
 * @returns {ParsedNavigation} Parsed navigation data matching Chronos fields
 */
export function parseNavigationNotification(notifTitle, notifText) {
  const fullText = `${notifTitle || ''} ${notifText || ''}`.trim();

  // Extract distance to next turn from the title (most common location)
  const { distance: nextTurnDist, remaining: titleRemaining } = extractDistance(notifTitle || '');

  // Extract direction instruction
  const direction = extractDirection(notifTitle || fullText);

  // Extract street name
  const street = extractStreet(fullText);

  // Parse sub-text for duration, total distance, eta
  const { duration, totalDistance, eta } = parseSubText(notifText);

  // Build the directions string (instruction + street)
  let directionsStr = direction;
  if (street && !directionsStr.toLowerCase().includes(street.toLowerCase())) {
    directionsStr = `${directionsStr} · ${street}`;
  }

  // Helper to extract an icon key based on the direction string
  const getIconKey = (dir) => {
    const d = (dir || '').toLowerCase();
    if (d.includes('left') || d.includes('u-turn')) return 'LEFT';
    if (d.includes('right')) return 'RIGHT';
    return 'UP';
  };

  // Truncate strings for the ESP32 display (OLED is 128px wide, ~21 chars at size 1)
  // CRITICAL: Aggressively trim to fix alignment on ESP32 LCD/OLED
  const truncate = (str, max = 40) => str ? str.trim().substring(0, max).trim() : '';

  return {
    title: truncate(nextTurnDist || titleRemaining, 20),       // Distance to next maneuver
    directions: truncate(directionsStr, 40),                      // Turn instruction
    duration: truncate(duration || totalDistance, 20),             // Time/distance remaining
    distance: truncate(totalDistance || duration, 20),             // Total distance
    eta: truncate(eta, 15),                                       // ETA
    speed: '',                                                     // Not available from notifications
    iconKey: getIconKey(direction),                               // 'LEFT', 'RIGHT', 'UP'
    rawTitle: notifTitle || '',
    rawText: notifText || '',
  };
}

/**
 * Check if a notification is likely a navigation instruction.
 * @param {string} title - Notification title
 * @param {string} text - Notification text
 * @returns {boolean}
 */
export function isNavigationNotification(title, text) {
  const combined = `${title || ''} ${text || ''}`.toLowerCase();
  
  // Must contain direction keywords OR distance info
  const hasDirection = DIRECTION_KEYWORDS.some(kw => combined.includes(kw));
  const hasDistance = DISTANCE_REGEX.test(combined);
  const hasArrival = combined.includes('arrive') || combined.includes('destination');

  return hasDirection || hasDistance || hasArrival;
}
