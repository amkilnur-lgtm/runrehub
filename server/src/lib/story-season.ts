const clubDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Yekaterinburg", year: "numeric", month: "2-digit", day: "2-digit"
});

// Январские дни завершают сезон, который начался в декабре прошлого года.
export function holidayYear(date: Date | string) {
  const [year, month, day] = clubDate.format(new Date(date)).split("-").map(Number);
  if (month === 12 && day >= 15) return String(year);
  if (month === 1 && day <= 15) return String(year - 1);
  return null;
}
