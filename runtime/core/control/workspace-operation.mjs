export async function workspaceOperation(req,extensionCall) {
  if(req.block_runtime_restart!==undefined&&typeof req.block_runtime_restart!=='boolean')throw Error('block_runtime_restart must be a boolean');
  if (typeof req.name !== 'string' || !req.name.trim()) throw Error('workspace name required');
  if (req.op === 'workspace-create')
    return extensionCall(null,'workspace.create',{name:req.name,poolSize:req.pool_size ?? 8,
      showInMenu:req.show_in_menu,blockRuntimeRestart:req.block_runtime_restart});
  if (req.op === 'workspace-configure')
    return extensionCall(null,'workspace.configure',{name:req.name,showInMenu:req.show_in_menu,blockRuntimeRestart:req.block_runtime_restart});
  if (req.op === 'workspace-resize')
    return extensionCall(null,'workspace.resize',{name:req.name,poolSize:req.pool_size});
  if (req.op === 'workspace-delete')
    return extensionCall(null,'workspace.delete',{name:req.name,force:Boolean(req.force)});
  throw Error(`unknown workspace operation: ${req.op}`);
}
