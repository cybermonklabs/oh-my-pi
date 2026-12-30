"""`parse_bash_result`: `artifactError` is the string omp sends, not an object."""

from __future__ import annotations

import unittest

from omp_rpc._wire import parse_bash_result

_RESULT = {
    "output": "tail",
    "cancelled": False,
    "truncated": True,
    "totalLines": 400,
    "totalBytes": 40_000,
    "outputLines": 10,
    "outputBytes": 1_000,
}


class BashResultArtifactErrorTests(unittest.TestCase):
    # If this regresses, a bash result whose output artifact was refused (or failed to write) fails to parse.
    def test_reads_a_refused_save_as_its_string(self) -> None:
        result = parse_bash_result({**_RESULT, "artifactError": "refused:EACCES"})
        self.assertEqual(result.artifact_error, "refused:EACCES")

    def test_reads_a_result_without_one(self) -> None:
        self.assertIsNone(parse_bash_result(_RESULT).artifact_error)


if __name__ == "__main__":
    unittest.main()
