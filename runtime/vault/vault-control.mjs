// Daemon side of Extension Advance → Vault. Requests reach here only through
// the control mailbox from a user-owned Advance tab (the Extension refuses a
// tab a Session owns), so a save or delete is the user's own. There is no
// IPC, CLI or Session Helper that writes the Vault.
import {CONFIG_ROOT,LOCAL_ROOT,PROFILE_NAME} from '../config-paths.mjs';
import {openVault} from './vault-store.mjs';
import {openSealedValue} from './vault-transport.mjs';

export function vaultControl({action,vault:args},{layout={config:CONFIG_ROOT,local:LOCAL_ROOT},profile=PROFILE_NAME,open=openVault}={}){
  const vault=open(layout);
  const view=extra=>({profile,entries:vault.list(),...extra});
  if(action==='vault-list')return view();
  if(action==='vault-save'){
    const {sealed,...entry}=args||{};
    const value=sealed?openSealedValue(sealed,entry.name):undefined;
    if(value===undefined&&!vault.list().some(e=>e.name===entry.name))throw Error('Enter a value for the new Vault entry');
    return view({saved:vault.save({...entry,value}).name});
  }
  if(action==='vault-delete')return view(vault.remove(args?.name));
  throw Error('Unknown Vault action');
}
