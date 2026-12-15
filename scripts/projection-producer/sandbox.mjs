import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { docker, inspect, logs } from '../projection-runner-image/docker.mjs';
import { checkStopped, initializeOwnerVolume } from '../projection-runner-image/owner-volume.mjs';
import { until } from '../projection-runner-image/smoke-docker.mjs';
import { checkpoint, exchange, harness, queue, runnerImage } from './pins.mjs';

const secret = () => randomBytes(24).toString('hex');
export const hardening = ['--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges'];

export class Qualification {
  constructor(root, network) {
    this.root = root;
    this.network = network;
    this.producers = {};
    this.volume = `${network}-owner`;
    this.label = `org.redemeine.producer-sandbox=${secret()}`;
    this.secrets = Object.fromEntries(['admin', 'pubpos', 'pubneg', 'worker', 'mongo', 'srcpos', 'srcneg', 'target'].map((role) => [role, secret()]));
  }

  owned(kind) {
    const filter = ['--filter', `label=${this.label}`];
    return docker(kind, 'ls', ...(kind === 'container' ? ['-a'] : []), ...(kind === 'volume' ? [] : ['--no-trunc']), '-q', ...filter)
      .split('\n')
      .filter(Boolean);
  }

  create() {
    const gateway = 'com.docker.network.bridge.gateway_mode_ipv4';
    const id = docker('network', 'create', '--label', this.label, '--internal', '--opt', `${gateway}=isolated`, this.network);
    const details = inspect('network', id);
    assert(details.Internal && !details.EnableIPv6 && details.Options[gateway] === 'isolated');
    assert.equal(docker('volume', 'create', '--label', this.label, '--driver=local', this.volume), this.volume);
    assert.deepEqual(this.owned('volume'), [this.volume]);
  }

  run(suffix, image, { args = [], cmd = [] } = {}) {
    const id = docker(
      'run',
      '--detach',
      '--name',
      `${this.network}-${suffix}`,
      '--pull=never',
      '--network',
      this.network,
      '--restart=no',
      '--label',
      this.label,
      ...args,
      image,
      ...cmd
    );
    const details = inspect('container', id);
    assert.equal(details.Image, image);
    assert.deepEqual(Object.keys(details.HostConfig.PortBindings ?? {}), []);
    assert.deepEqual(Object.keys(details.NetworkSettings.Networks), [this.network]);
    return id;
  }

  environment(name, values) {
    const path = join(this.root, `${name}.env`);
    writeFileSync(
      path,
      `${Object.entries(values)
        .map(([key, value]) => `${key}=${value}`)
        .join('\n')}\n`,
      { flag: 'wx', mode: 0o600 }
    );
    return path;
  }

  mongoUri(as, database, app) {
    return `mongodb://${as}:${this.secrets[as]}@control:27017/?replicaSet=qual&authSource=${database}&appName=${app}`;
  }

  rabbitUri(as, host, lane) {
    return `amqp://${as}:${this.secrets[as]}@${host}:5672/${lane}`;
  }

  async databases(mongoImage, rabbitImage, step) {
    step('Rabbit container creation');
    this.startRabbit(rabbitImage);
    step('Mongo replica set bootstrap');
    await this.startMongo(mongoImage);
    step('Rabbit startup');
    await this.waitRabbit();
    step('in-network controller startup');
    this.startController();
  }

  async startMongo(mongoImage) {
    const key = join(this.root, 'mongo.key');
    writeFileSync(key, randomBytes(90).toString('base64'), { flag: 'wx', mode: 0o600 });
    const server = this.run('mongo', mongoImage, {
      args: ['--network-alias', 'mongo', '--add-host', 'control:127.0.0.1', '--mount', `type=bind,source=${key},target=/run/qual-key,readonly`],
      cmd: [
        'bash',
        '-ec',
        'install -o mongodb -g mongodb -m 400 /run/qual-key /tmp/key; exec gosu mongodb mongod --replSet qual --bind_ip_all --keyFile /tmp/key --wiredTigerCacheSizeGB 0.25'
      ]
    });
    const mongo = (script) => docker('exec', server, 'mongosh', '--quiet', '--eval', script);
    await until(() => {
      try {
        return mongo('db.adminCommand({ping:1}).ok') === '1';
      } catch {
        return false;
      }
    }, 'Mongo ping');
    // Both initial and discovered client topology addresses pass the relay.
    // Only the replica-set member itself resolves its advertised host locally.
    mongo("rs.initiate({_id:'qual',members:[{_id:0,host:'control:27017'}]})");
    await until(() => mongo('db.hello().isWritablePrimary') === 'true', 'Mongo primary');
    // Bootstrap via localhost exception; keep values out of argv.
    docker('cp', this.environment('mongo', { QUAL_MONGO_PASSWORD: this.secrets.mongo }), `${server}:/tmp/bootstrap.env`);
    docker(
      'exec',
      server,
      'bash',
      '-ec',
      `set -a; . /tmp/bootstrap.env; rm /tmp/bootstrap.env; exec mongosh --quiet --eval '
      db.getSiblingDB("admin").createUser({user:"mongo",pwd:process.env.QUAL_MONGO_PASSWORD,roles:["root"]})'`
    );
  }

  startRabbit(rabbitImage) {
    const env = this.environment('rabbit', {
      RABBITMQ_DEFAULT_USER: 'admin',
      RABBITMQ_DEFAULT_PASS: this.secrets.admin,
      RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS: '+S 2:2',
      RABBITMQ_CTL_ERL_ARGS: '+S 2:2 +SDcpu 2 +SDio 2'
    });
    this.rabbit = this.run('rabbit', rabbitImage, { args: ['--network-alias', 'rabbit', '--env-file', env] });
  }

  async waitRabbit() {
    await until(() => {
      try {
        docker('exec', this.rabbit, 'rabbitmqctl', 'await_startup', '--timeout', '3');
        return true;
      } catch {
        assert(inspect('container', this.rabbit).State.Running, 'Rabbit exited during startup');
        return false;
      }
    }, 'Rabbit startup');
    execFileSync('bash', [join(import.meta.dirname, '../check-greenfield-rabbit-provisioning.sh'), 'docker', 'exec', this.rabbit, 'rabbitmqctl', '--quiet']);
  }

  startController() {
    // Let definitions/projection commands run with only target-DB permissions.
    this.controller = this.run('control', runnerImage, {
      args: [
        ...hardening,
        '--network-alias',
        'control',
        '--env-file',
        this.environment('control', {
          ADMIN_MONGO: this.mongoUri('mongo', 'admin', 'observer'),
          RUNNER_MONGO: this.mongoUri('target', 'views', 'qualified-runner'),
          POSITIVE_PASSWORD: this.secrets.srcpos,
          NEGATIVE_PASSWORD: this.secrets.srcneg,
          TARGET_PASSWORD: this.secrets.target,
          ADMIN_POSITIVE: this.rabbitUri('admin', 'rabbit', 'positive'),
          ADMIN_NEGATIVE: this.rabbitUri('admin', 'rabbit', 'negative'),
          WORKER_NEGATIVE: this.rabbitUri('worker', 'control', 'negative')
        }),
        '--mount',
        this.mountScripts()
      ],
      cmd: [harness, 'serve']
    });
  }

  mountScripts() {
    return `type=bind,source=${join(import.meta.dirname, '..')},target=/qualification,readonly`;
  }

  wireController(step) {
    step('Rabbit vhosts and credentials');
    for (const lane of ['positive', 'negative']) docker('exec', this.rabbit, 'rabbitmqctl', 'add_vhost', lane);
    // Rabbit CLI takes password on stdin when omitted.
    for (const role of ['pubpos', 'pubneg', 'worker']) {
      const path = this.environment(`rabbit-${role}`, { QUAL_PASSWORD: this.secrets[role] });
      docker('cp', path, `${this.rabbit}:/tmp/qual-${role}`);
      docker('exec', this.rabbit, 'sh', '-ec', `. /tmp/qual-${role}; rm /tmp/qual-${role}; printf '%s\\n' "$QUAL_PASSWORD" | rabbitmqctl add_user ${role}`);
    }
    for (const [lane, role] of [
      ['positive', 'pubpos'],
      ['negative', 'pubneg']
    ]) {
      docker('exec', this.rabbit, 'rabbitmqctl', 'set_permissions', '-p', lane, 'admin', '.*', '.*', '.*');
      docker('exec', this.rabbit, 'rabbitmqctl', 'set_permissions', '-p', lane, role, '^tapeworm\\.master\\.commits$', '^tapeworm\\.master\\.commits$', '^$');
    }
    docker(
      'exec',
      this.rabbit,
      'rabbitmqctl',
      'set_permissions',
      '-p',
      'positive',
      'worker',
      '^(rdm\\.projection\\.commits|dead)$',
      '^dead$',
      '^rdm\\.projection\\.commits$'
    );
    step('fixture topology and source ACLs');
    return this.control('setup');
  }

  control(...args) {
    return JSON.parse(docker('exec', this.controller, 'node', harness, ...args));
  }

  settled(lane) {
    const rows = JSON.parse(
      docker('exec', this.rabbit, 'rabbitmqctl', '--quiet', 'list_queues', '-p', lane, 'name', 'messages_ready', 'messages_unacknowledged', '--formatter=json')
    );
    return rows.length === 4 && rows.every(({ messages_ready, messages_unacknowledged }) => messages_ready === 0 && messages_unacknowledged === 0);
  }

  checkNoDefaultRoute(id) {
    const table = docker('exec', id, 'cat', '/proc/net/route');
    const destinations = table
      .split('\n')
      .slice(1)
      .map((line) => line.trim().split(/\s+/u)[1]);
    assert(destinations.length > 0 && !destinations.includes('00000000'), 'Runtime container must have no IPv4 default route');
  }

  publisher(image, lane) {
    const positive = lane === 'positive';
    const id = this.run(`publisher-${lane}`, image, {
      args: [
        '--stop-timeout',
        '20',
        '--env-file',
        this.environment(`publisher-${lane}`, {
          MONGODB_URI: this.mongoUri(positive ? 'srcpos' : 'srcneg', lane, `stock-${lane}`),
          DATABASE: lane,
          COLLECTION: 'commits',
          RABBITMQ_URI: this.rabbitUri(positive ? 'pubpos' : 'pubneg', 'control', lane),
          EXCHANGE: exchange,
          RESUME_COLLECTION: 'tw_dispatcher_state',
          WATCH_MODE: 'changeStream',
          FEED_ID: `${this.network}-${lane}`,
          CHECKPOINT_KEY: checkpoint,
          TENANT: lane
        })
      ]
    });
    this.producers[lane] = id;
    return id;
  }

  producerDiagnostics() {
    return Object.fromEntries(
      Object.entries(this.producers).map(([lane, id]) => {
        const {
          State: { Running: running, ExitCode: exitCode }
        } = inspect('container', id);
        const { stdout, stderr } = logs(id);
        const text = `${stdout}\n${stderr}`;
        const categories = [
          /Dispatcher started/u,
          /Dispatcher retry/u,
          /Dispatcher fatal/u,
          /Authentication failed/iu,
          /not authorized/iu,
          /ACCESS[_ -]REFUSED/iu,
          /NOT[_ -]ALLOWED/iu,
          /ECONNREFUSED/u,
          /ENOTFOUND/u,
          /MongoServerSelectionError/u,
          /Expected BSON Timestamp/u,
          /MODULE_NOT_FOUND/u,
          /ERR_[A-Z_]+/u,
          /Could not decode/u,
          /namespace/iu,
          /timed out/iu,
          /server selection/iu
        ];
        return [lane, { running, exitCode, categories: categories.filter((pattern) => pattern.test(text)).map(({ source }) => source) }];
      })
    );
  }

  worker(receipt, name) {
    execFileSync(process.execPath, [join(import.meta.dirname, '../projection-runner-image/owner-volume.mjs'), 'verify', runnerImage, this.volume], {
      timeout: 35000
    });
    const env = this.environment(name, {
      REDEMEINE_MONGO_URI: this.mongoUri('target', 'views', 'qualified-runner'),
      REDEMEINE_MONGO_DATABASE: 'views',
      REDEMEINE_RABBIT_URI: this.rabbitUri('worker', 'control', 'positive').replace(':5672/', ':5673/'),
      REDEMEINE_RABBIT_QUEUE: queue,
      REDEMEINE_PARTITION_ID: 'master',
      REDEMEINE_DEAD_LETTER_EXCHANGE: 'dead',
      REDEMEINE_DEAD_LETTER_ROUTING_KEY: 'failed'
    });
    const bindings = {
      '<container>': `${this.network}-${name}`,
      '<internal-network>': this.network,
      '<grace-seconds>': '40',
      '<env-file>': env,
      '<owner-volume>': this.volume,
      '<local-image-id>': runnerImage
    };
    const argv = receipt.invocation.argv.slice(1).map((arg) =>
      arg.replaceAll(/<[^>]+>/gu, (key) => {
        assert(Object.hasOwn(bindings, key));
        return bindings[key];
      })
    );
    argv.splice(1, 0, '--label', this.label);
    this.liveWorker = bindings['<container>'];
    const id = docker(...argv);
    const details = inspect('container', id);
    assert.equal(details.Image, runnerImage);
    assert.deepEqual([details.Path, ...details.Args], [...receipt.process.entrypoint, ...receipt.process.cmd]);
    assert.equal(details.Config.User, `${receipt.process.uid}:${receipt.process.gid}`);
    assert.equal(details.HostConfig.ReadonlyRootfs, true);
    assert.deepEqual(details.HostConfig.CapDrop, ['ALL']);
    assert.deepEqual(details.HostConfig.SecurityOpt, ['no-new-privileges']);
    assert.deepEqual(Object.keys(details.HostConfig.PortBindings ?? {}), []);
    assert.deepEqual(Object.keys(details.NetworkSettings.Networks), [this.network]);
    return id;
  }

  close() {
    let clean = true;
    if (this.liveWorker) {
      try {
        const worker = inspect('container', this.liveWorker);
        assert(this.owned('container').includes(worker.Id));
        if (worker.State.Running) docker('stop', worker.Id);
        checkStopped(runnerImage, this.volume, worker.Id);
      } catch {
        clean = false;
      }
    }
    const anonymous = new Set();
    for (const id of this.owned('container')) {
      for (const { Type, Name } of inspect('container', id).Mounts) {
        if (Type === 'volume' && Name !== this.volume) anonymous.add(Name);
      }
      docker('container', 'rm', '-fv', id);
    }
    for (const id of this.owned('network')) docker('network', 'rm', id);
    if (clean) {
      for (const name of this.owned('volume')) docker('volume', 'rm', name);
    }
    assert.deepEqual(this.owned('container'), []);
    assert.deepEqual(this.owned('network'), []);
    assert(
      !docker('volume', 'ls', '-q')
        .split('\n')
        .some((name) => anonymous.has(name))
    );
    assert(clean && !this.owned('volume').length, 'Unclean runner or owner volume retained');
  }

  commission() {
    initializeOwnerVolume(runnerImage, this.volume);
  }
}
