"""Run Frontier-Eval with the cognitive harness registered in this process."""

from frontier_eval.cli import main
from frontier_eval.registry_algorithms import _ALGORITHMS

from .algorithm import CognitiveHarnessAlgorithm
from .bare_pi import BarePiAlgorithm
from .pi_algorithm import CognitivePiAlgorithm

_ALGORITHMS[CognitiveHarnessAlgorithm.NAME] = CognitiveHarnessAlgorithm
_ALGORITHMS[BarePiAlgorithm.NAME] = BarePiAlgorithm
_ALGORITHMS[CognitivePiAlgorithm.NAME] = CognitivePiAlgorithm
main()
