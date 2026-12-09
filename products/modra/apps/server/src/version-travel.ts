/** Revision references shared by the legacy project and native v2 branch.
 * Restoring a snapshot is a new commit: old snapshots are never rewritten.
 */
export type RevisionHistory={undoStack:number[];redoStack:number[]};

export function revisionHistory(
  history:Partial<RevisionHistory>,revision:number
):RevisionHistory{
  // Pre-history legacy and native snapshots did not always persist stacks.
  const undoStack=history.undoStack??Array.from(
    {length:Math.min(revision-1,100)},(_,i)=>revision-Math.min(revision-1,100)+i);
  return {undoStack:[...undoStack],redoStack:[...(history.redoStack??[])]};
}

export function afterRevisionCommit(
  history:Partial<RevisionHistory>,revision:number
):RevisionHistory{
  const {undoStack}=revisionHistory(history,revision);
  return {undoStack:[...undoStack,revision].slice(-100),redoStack:[]};
}

export function planRevisionTravel(
  history:Partial<RevisionHistory>,revision:number,direction:'undo'|'redo'
):RevisionHistory&{targetRevision:number}{
  const {undoStack,redoStack}=revisionHistory(history,revision);
  const stack=direction==='undo'?undoStack:redoStack;
  if(!stack.length)
    throw new Error(direction==='undo'?'没有可撤销的操作':'没有可重做的操作');
  return {
    targetRevision:stack[stack.length-1],
    undoStack:direction==='undo'?undoStack.slice(0,-1):[...undoStack,revision].slice(-100),
    redoStack:direction==='redo'?redoStack.slice(0,-1):[...redoStack,revision].slice(-100)
  };
}
