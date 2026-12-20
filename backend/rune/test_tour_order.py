"""A file's layer comes from the files that import it, and its own tests don't decide it."""

from rune.graph_assembler import _assign_layers


def test_a_files_own_tests_do_not_decide_its_layer():
    profiles = [
        {"path": "rune/nn_extractor.py", "role": "leaf"},
        {"path": "rune/test_nn_a.py", "role": "test"},
        {"path": "rune/test_nn_b.py", "role": "test"},
        {"path": "rune/routes/visualize.py", "role": "router"},
        {"path": "tests/helpers.py", "role": "leaf"},
        {"path": "tests/test_x.py", "role": "test"},
    ]
    dep_data = {
        "reverse_adjacency": {
            "rune/nn_extractor.py": ["rune/test_nn_a.py", "rune/test_nn_b.py", "rune/routes/visualize.py"],
            "tests/helpers.py": ["tests/test_x.py"],
        }
    }

    layers = _assign_layers(profiles, dep_data)

    assert layers["rune/nn_extractor.py"] == "routes"  # its one non-test importer, not its two tests
    assert layers["tests/helpers.py"] == "tests"  # imported only by tests: tests decide
