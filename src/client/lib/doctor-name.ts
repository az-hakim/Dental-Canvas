/**
 * The doctor's name is printed in a few places (dashboard greeting,
 * prescriptions, invoices) where the practice used to always get a “Dr.”
 * prefix. Settings → Profile now stores `doctor_title` ("dr" to show it,
 * "none" to leave it off), and these helpers keep that preference consistent
 * everywhere. The stored value defaults to "dr", so older clinics keep the
 * exact wording they had before.
 */

/** True when “Dr.” should sit in front of the doctor's name. */
export function showsDoctorTitle(value: string | null | undefined): boolean {
  return (value ?? "").trim().toLowerCase() !== "none";
}

/** Drop a leading “Dr”/“Dr.” the doctor may have typed into the name field. */
export function stripDoctorTitle(name: string): string {
  return name.trim().replace(/^dr\.?\s+/i, "");
}

/**
 * The doctor's name ready for display: prefixed once with “Dr.” when the
 * practice wants it, and left bare (even if the name itself says “Dr.”) when
 * it does not. `fallback` is returned when no name is set.
 */
export function doctorDisplayName(
  name: string,
  showTitle = true,
  fallback = "",
): string {
  const trimmed = name.trim();
  if (!trimmed) return fallback;
  if (!showTitle) return stripDoctorTitle(trimmed) || trimmed;
  return /^dr\.?(\s|$)/i.test(trimmed) ? trimmed : `Dr. ${trimmed}`;
}
