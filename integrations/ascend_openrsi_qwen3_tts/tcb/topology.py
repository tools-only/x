"""Fixed four-card work topology with the online cards excluded."""

from dataclasses import dataclass

from ..npu_profiler import assert_isolated_devices


@dataclass(frozen=True)
class AscendClusterTopology:
    protected: tuple[int, ...] = (0, 1, 2, 3)
    dev_device: int = 4
    sealed_device: int = 5
    asr_device: int = 6
    standby_device: int = 7

    def validate(self) -> tuple[int, ...]:
        workers = (self.dev_device, self.sealed_device, self.asr_device, self.standby_device)
        if len(set(workers)) != 4 or set(workers).intersection(set(self.protected) | {0, 1, 2, 3}) or any(device < 0 for device in workers):
            raise PermissionError("work cards must be distinct and exclude protected cards 0-3")
        return workers


def validate_visible_devices(value: str | None) -> list[int]:
    return assert_isolated_devices(value)
