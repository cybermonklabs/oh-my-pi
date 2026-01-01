from omp_rpc._wire import parse_bash_result

UNCONFIRMED_NOTICE = (
    "[Command cancelled, but its run had not ended 5 seconds after the cancel: its stop is not confirmed]\n"
)


def test_a_stop_that_is_not_confirmed_is_its_own_state() -> None:
    unconfirmed = parse_bash_result(
        {
            "output": UNCONFIRMED_NOTICE,
            "cancelled": False,
            "stopUnconfirmed": True,
            "truncated": False,
            "totalLines": 1,
            "totalBytes": 99,
            "outputLines": 1,
            "outputBytes": 99,
        }
    )
    assert unconfirmed.cancelled is False
    assert unconfirmed.stop_unconfirmed is True

    stopped = parse_bash_result(
        {
            "output": "[Command cancelled]\n",
            "cancelled": True,
            "truncated": False,
            "totalLines": 1,
            "totalBytes": 20,
            "outputLines": 1,
            "outputBytes": 20,
        }
    )
    assert stopped.cancelled is True
    assert stopped.stop_unconfirmed is None
