import '@angular/compiler';
import { EnvironmentInjector, NgModule, Provider, createEnvironmentInjector, createNgModule } from '@angular/core';

@NgModule()
class TestRootModule {}

/**
 * Creates an `EnvironmentInjector` parented to a real NgModule injector, so tests do not need to cast a null parent.
 * Destroying the returned injector also destroys the backing module ref.
 */
export function createTestInjector(providers: Array<Provider>): EnvironmentInjector {
  const moduleRef = createNgModule(TestRootModule);
  const injector = createEnvironmentInjector(providers, moduleRef.injector);
  const destroyInjector = injector.destroy.bind(injector);
  injector.destroy = () => {
    destroyInjector();
    moduleRef.destroy();
  };
  return injector;
}
