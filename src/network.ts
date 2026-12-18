import { EventEmitter } from "node:events";

export interface Contract<I, O> {
  name: string;
  input(value: unknown): I;
  output(value: unknown): O;
}

export interface Message {
  from: string;
  to: string;
  contract: string;
  requestId: string;
  payload: unknown;
}

type Receiver = (message: Message) => Promise<unknown>;

/** Transport local. Chaque instance conserve ses propres contrats et son état. */
export class Network {
  private nodes = new Map<string, Receiver>();

  connect(id: string, receive: Receiver) {
    if (!id.trim() || this.nodes.has(id)) throw new Error(`Adresse invalide ou occupée : ${id}`);
    this.nodes.set(id, receive);
    return () => {
      if (this.nodes.get(id) === receive) this.nodes.delete(id);
    };
  }

  async deliver(message: Message) {
    const receive = this.nodes.get(message.to);
    if (!receive) throw new Error(`Usine introuvable : ${message.to}`);
    if (!message.requestId.trim()) throw new Error("requestId obligatoire");
    return structuredClone(await receive(structuredClone(message)));
  }
}

export interface Plugin {
  id: string;
  install(node: FactoryNode): void;
}

export class FactoryNode extends EventEmitter {
  private handlers = new Map<string, Receiver>();
  private plugins = new Set<string>();
  readonly disconnect: () => void;

  constructor(readonly address: string, private readonly network = new Network()) {
    super();
    this.disconnect = network.connect(address, async message => {
      const receive = this.handlers.get(message.contract);
      if (!receive) throw new Error(`Contrat inconnu sur ${address} : ${message.contract}`);
      return receive(message);
    });
  }

  use(plugin: Plugin) {
    if (this.plugins.has(plugin.id)) throw new Error(`Plugin déjà installé : ${plugin.id}`);
    const before = new Map(this.handlers);
    try {
      plugin.install(this);
      this.plugins.add(plugin.id);
    } catch (error) {
      this.handlers = before;
      throw error;
    }
    return this;
  }

  handle<I, O>(contract: Contract<I, O>, run: (input: I, message: Message) => O | Promise<O>) {
    if (this.handlers.has(contract.name)) throw new Error(`Contrat déjà enregistré : ${contract.name}`);
    this.handlers.set(contract.name, async message =>
      contract.output(await run(contract.input(message.payload), message)));
  }

  async request<I, O>(to: string, contract: Contract<I, O>, payload: NoInfer<I>, requestId: string): Promise<O> {
    const result = await this.network.deliver({
      from: this.address, to, contract: contract.name, requestId, payload: contract.input(payload),
    });
    return contract.output(result);
  }
}
