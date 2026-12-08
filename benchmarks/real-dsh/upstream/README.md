The benchmark judge adapters here come from AnySwarm at
[`bc81d7e`](https://github.com/AnySwarm/anyswarm/tree/bc81d7e67a110abf783df83b58710ecb78e39a27).
The FATE checker and Lean verifiers come from `benchmarks/fate`, and the
Lean source policy comes from `examples/taskpool/services/judge`. The
FrontierCS 2 Pumpkin bridge and process runner come from
`examples/autoresearch`. Local imports point to the copied TypeScript files.
The files retain the upstream [MIT license](LICENSE).

The ProgramBench source packer came from `benchmarks/programbench-pastel`.
The Pumpkin bridge now uses explicit constructor assignments so Node can
load it with built-in TypeScript stripping.
