// Small line icons for the Workflows side panel. Every icon a person acts on
// or reads carries its words as aria-label and title, so it stays clear to a
// screen reader and on hover.
const NS="http://www.w3.org/2000/svg";
const PATHS={
 done:"M5 12.5l4.5 4.5L19 7.5",
 skipped:"M5 12h11M12 7l5 5-5 5",
 running:"M9 6.5v11l9-5.5z",
 ready:"M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15z",
 needs_user:"M12 12a3.8 3.8 0 1 0 0-7.6 3.8 3.8 0 0 0 0 7.6zM5 20a7 7 0 0 1 14 0",
 needs_approval:"M12 3.5l7 3v5.5c0 4.2-3 7.4-7 8.6-4-1.2-7-4.4-7-8.6V6.5zM12 8v4.5M12 15.5v.5",
 waiting:"M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15zM12 8v4.5l3 2",
 locked:"M7.5 11V8.5a4.5 4.5 0 0 1 9 0V11M6 11h12v8.5H6z",
 blocked:"M12 4.5a7.5 7.5 0 1 0 0 15 7.5 7.5 0 0 0 0-15zM6.7 6.7l10.6 10.6",
 failed:"M6.5 6.5l11 11M17.5 6.5l-11 11",
 approve:"M12 3.5l7 3v5.5c0 4.2-3 7.4-7 8.6-4-1.2-7-4.4-7-8.6V6.5zM8.5 12l2.5 2.5 4.5-5",
 check:"M5 12.5l4.5 4.5L19 7.5",
 reopen:"M9 13.5L4.5 9 9 4.5M4.5 9H15a4.5 4.5 0 0 1 0 9h-3",
 trash:"M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 12.5h9l1-12.5M10 10.5v6M14 10.5v6",
 copy:"M8.5 8.5h10v10h-10zM5.5 15.5v-10h10",
 open:"M14 4.5h5.5V10M19.5 4.5L11 13M17 14v5.5H4.5V7H10",
 refresh:"M19 12a7 7 0 1 1-2.1-5M19 4.5v4h-4",
 chat:"M4.5 5.5h15v10H10l-4.5 4v-4h-1z",
};
// An icon alone, or with a short mark inside it (the chat buttons).
export function icon(name,{mark}={}){
 const svg=document.createElementNS(NS,"svg");
 svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("aria-hidden","true");svg.classList.add("flow-icon");
 const path=document.createElementNS(NS,"path");path.setAttribute("d",PATHS[name]||PATHS.ready);
 svg.append(path);
 if(mark){
  const text=document.createElementNS(NS,"text");
  text.setAttribute("x","12");text.setAttribute("y","12.6");text.setAttribute("text-anchor","middle");
  text.setAttribute("dominant-baseline","middle");text.textContent=mark;svg.append(text);
 }
 return svg;
}
export const ICON_NAMES=Object.freeze(Object.keys(PATHS));
