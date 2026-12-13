import type {Store} from '../db.js';
import type {parsePluginReleasePackage} from '../plugin-release-package.js';
import {PluginRepository} from '../plugins.js';
import {currentUpgrade} from '../plugin-upgrade-operation.js';
import {ReleaseRepository,type RegistrationFence} from './repository.js';

type SignedPackage=ReturnType<typeof parsePluginReleasePackage>;

/** One read transaction per management snapshot. No route can separate
 * admission from registration, immutable publication or proof repair. */
export class ReleaseCatalog {
  constructor(private readonly store:Pick<Store,'pluginAccessRead'|'pluginAccessWrite'>){}

  registration(id:string){
    return this.store.pluginAccessRead(db=>new ReleaseRepository(db).registration(id));
  }
  preflight(pkg:SignedPackage){
    return this.store.pluginAccessRead(db=>new ReleaseRepository(db).preflight(pkg));
  }
  save(pkg:SignedPackage,install:boolean,expected?:RegistrationFence){
    return this.store.pluginAccessWrite(db=>new ReleaseRepository(db).save(pkg,install,expected));
  }
  state(id:string){
    return this.store.pluginAccessRead(db=>new ReleaseRepository(db).state(id));
  }
  overview(id:string){
    return this.store.pluginAccessRead(db=>{
      const repo=new ReleaseRepository(db);
      return {...repo.state(id),releases:repo.versions(id),operation:currentUpgrade(db,id)};
    });
  }
  versions(id:string){
    return this.store.pluginAccessRead(db=>{
      new PluginRepository(db).get(id);
      return new ReleaseRepository(db).versions(id);
    });
  }
  archive(id:string,version:string){
    return this.store.pluginAccessRead(db=>new ReleaseRepository(db).archive(id,version));
  }
}
