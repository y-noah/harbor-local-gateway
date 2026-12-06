// Integer-millisecond [start,end) bounds equivalent to the 168-hour
// employee allowance window (at - 168 hours, at].
export function rollingReferenceWindow(at=Date.now()) {
  const end=at+1;
  return {start:end-7*86400000,end,timeZone:'Asia/Shanghai',days:7};
}
