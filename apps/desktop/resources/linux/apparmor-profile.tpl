abi <abi/4.0>,
include <tunables/global>

profile "${executable}" "/opt/${sanitizedProductName}/${executable}" flags=(unconfined) {
  userns,
  # Some newer host kernels still mediate networking for an unconfined stacked profile.
  network,

  include if exists <local/${executable}>
}
