package view

import (
	"slices"
	"strings"

	"github.com/egoist/mygo/ui"

	"obelisk/clients/mygo/internal/session"
	"obelisk/clients/mygo/internal/state"
	"obelisk/clients/mygo/internal/t3rpc"
)

// newThreadForm holds the names shown in the pickers. Each name picks one item: names that
// several items share carry what tells them apart (distinctNames).
type newThreadForm struct {
	open     bool
	project  string
	provider string
	model    string
}

func (a *App) openNewThread() {
	a.newThread = newThreadForm{open: true}
}

func (a *App) newThreadDialog(c *ui.Context) {
	f := &a.newThread
	ui.Modal(c, &f.open, func() {
		projects := a.session.Sidebar()
		projectNames := projectNames(projects)
		providers := a.session.SelectableProviders()
		providerNames := providerNames(providers)
		// Projects and providers may arrive after the window opens, from the shell and config streams.
		if f.project == "" && len(projects) > 0 {
			f.project = projectNames[max(projectOfThread(projects, a.session.SelectedThreadID()), 0)]
		}
		if f.provider == "" && len(providers) > 0 {
			f.provider = providerNames[0]
			f.model = defaultModelName(providers[0].Models)
		}
		providerIndex := slices.Index(providerNames, f.provider)
		var models []t3rpc.ServerProviderModel
		if providerIndex >= 0 {
			models = providers[providerIndex].Models
		}
		ui.Column(c).Gap(12).Width(360).Children(func() {
			// Without a project the server makes a scratch one (projects.ensureScratch).
			if len(projects) > 0 {
				ui.Combobox(c.Key("project"), &f.project, projectNames).Label("Project")
			}
			if ui.Select(c.Key("provider"), &f.provider, providerNames).Label("Provider").Changed() {
				providerIndex = slices.Index(providerNames, f.provider)
				models = providers[providerIndex].Models
				f.model = defaultModelName(models)
			}
			modelNames := modelNames(models)
			ui.Combobox(c.Key("model"), &f.model, modelNames).Label("Model")
			projectIndex := slices.Index(projectNames, f.project)
			modelIndex := slices.Index(modelNames, f.model)
			ready := a.session.Status() == session.StatusConnected &&
				providerIndex >= 0 && modelIndex >= 0 && (projectIndex >= 0 || len(projects) == 0)
			ui.Row(c).Gap(8).Justify(ui.End).Children(func() {
				if ui.Button(c, "Cancel").Clicked() {
					f.open = false
				}
				if ui.PrimaryButton(c, "Create").Disabled(!ready).Clicked() {
					projectID := ""
					if projectIndex >= 0 {
						projectID = projects[projectIndex].ID
					}
					a.session.CreateThread(projectID, providers[providerIndex].InstanceID, models[modelIndex].Slug)
					f.open = false
				}
			})
		})
	})
}

// projectOfThread returns the index of the project holding the thread, or -1.
func projectOfThread(projects []state.SidebarProject, threadID string) int {
	return slices.IndexFunc(projects, func(p state.SidebarProject) bool {
		return slices.ContainsFunc(p.Threads, func(th state.SidebarThread) bool { return th.ID == threadID })
	})
}

func defaultModelName(models []t3rpc.ServerProviderModel) string {
	names := modelNames(models)
	if i := slices.IndexFunc(models, func(m t3rpc.ServerProviderModel) bool { return m.IsDefault }); i >= 0 {
		return names[i]
	}
	if len(names) > 0 {
		return names[0]
	}
	return ""
}

// projectNames tells projects of one title apart by the end of their workspace roots.
func projectNames(projects []state.SidebarProject) []string {
	titles := make([]string, len(projects))
	groups := map[string][]int{}
	for i, p := range projects {
		titles[i] = p.Title
		groups[p.Title] = append(groups[p.Title], i)
	}
	details := make([]string, len(projects))
	for _, group := range groups {
		roots := make([]string, len(group))
		for k, i := range group {
			roots[k] = projects[i].WorkspaceRoot
		}
		for k, suffix := range pathSuffixes(roots) {
			details[group[k]] = suffix
		}
	}
	return distinctNames(titles, details)
}

func providerNames(providers []state.SelectableProvider) []string {
	names := make([]string, len(providers))
	ids := make([]string, len(providers))
	for i, p := range providers {
		names[i], ids[i] = p.DisplayName, p.InstanceID
	}
	return distinctNames(names, ids)
}

func modelNames(models []t3rpc.ServerProviderModel) []string {
	names := make([]string, len(models))
	slugs := make([]string, len(models))
	for i, m := range models {
		names[i], slugs[i] = m.Name, m.Slug
	}
	return distinctNames(names, slugs)
}

// distinctNames adds its detail to each name that other items share.
func distinctNames(names, details []string) []string {
	count := map[string]int{}
	for _, name := range names {
		count[name]++
	}
	out := slices.Clone(names)
	for i, name := range names {
		if count[name] > 1 {
			out[i] = name + " (" + details[i] + ")"
		}
	}
	return out
}

// pathSuffixes returns for each path the fewest trailing parts that no other path ends with.
func pathSuffixes(paths []string) []string {
	parts := make([][]string, len(paths))
	for i, path := range paths {
		parts[i] = strings.FieldsFunc(path, func(r rune) bool { return r == '/' || r == '\\' })
	}
	tail := func(p []string, n int) string { return strings.Join(p[max(len(p)-n, 0):], "/") }
	suffixes := make([]string, len(paths))
	for i, p := range parts {
		for n := 1; ; n++ {
			suffix := tail(p, n)
			shared := false
			for j, q := range parts {
				shared = shared || (j != i && tail(q, n) == suffix)
			}
			if !shared || n >= len(p) {
				suffixes[i] = suffix
				break
			}
		}
	}
	return suffixes
}
